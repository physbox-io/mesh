/**
 * Collars and lapels, as cloth like any other add-on (garmentAddOns): cut
 * flat, sewn on, and started in the shape they are worn in, so the drape has
 * nothing to fold.
 *
 *  - Lapels: the plan cuts each front along its roll line (`lapelCuts`, a
 *    plane from the break at the opening up to the neckline). The front then
 *    runs on past that line, and past the opening, into the lapel: one
 *    pattern piece with the front, its points along the roll line the front's
 *    own. It starts turned back over the front, each point where it lands
 *    folded across the roll line, and is pressed there (its bends rest as
 *    it starts).
 *  - A collar: a band along the neckline, its neck edge the neckline's own
 *    points (sewn by arc length because it is built on them), standing up
 *    the neck, folded at the roll line and coming down over the stand and
 *    onto the garment. Modelled in 3D like the garment, then flattened: the
 *    pattern piece is whatever that shape cuts flat to. A fall wider than the
 *    stand reaches further from the neck, so its outer edge comes out longer,
 *    as a drafted collar's is.
 */

import type { BodyFormMeasurements, GarmentCollar, GarmentLapels, GarmentPlane } from '../../types/cloth';
import type { BodyLandmarks } from './bodyForm';
import { bodyFormSection } from './bodyForm';
import { closestOnTri } from './clothColliders';
import { meshOutline } from './clothMesh';
import { flattenPanel } from './garmentFlatten';
import { flatTack, nearestTack, type AddOnPiece, type AddOnTack, type HostPanel } from './garmentAddOns';

type V3 = number[];
const sub = (a: V3, b: V3) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a: V3, b: V3, k = 1) => [a[0] + b[0] * k, a[1] + b[1] * k, a[2] + b[2] * k];
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V3, b: V3) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const len = (a: V3) => Math.hypot(a[0], a[1], a[2]);
const unit = (a: V3) => { const l = len(a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
const given = <T extends object>(o: T | undefined): Partial<T> => Object.fromEntries(Object.entries(o ?? {}).filter(([, v]) => v !== undefined)) as Partial<T>;

export const LAPEL_DEFAULTS: Required<GarmentLapels> = { break: 0.22, width: 0.075, peak: 0.01, rollAt: 0.8, notch: 0.035, shawl: false };
export const COLLAR_DEFAULTS: Required<Omit<GarmentCollar, 'standFront' | 'material' | 'materialOverrides' | 'rgba'>> = { stand: 0.03, fall: 0.045, point: 0, round: 0, separateStand: false };

/** How far a turned-back or overlying layer stands off the cloth under it: the cloth's thickness and a little. */
const LAYER_OFF = 0.0045;
/** Clearance for turned-back lapels over the chest (matches `LAYER_OFF` so shawl collars at `2 * LAYER_OFF` stay clear). */
const LAPEL_OFF = LAYER_OFF;
/** A collar's stand leans in toward the neck at most this much (tan 15 degrees), and stays this far off it past its garment's own room off the body (restOff), metres. */
const STAND_LEAN = 0.27, STAND_CLEAR = 0.003;
/** A lapel's gorge follows the neckline into its roll line, turned at most this far from square to the roll line, radians. */
const GORGE_TURN = Math.PI / 6;
/** How far apart a collar's two ends start where they meet round a closed neckline, metres. */
const END_GAP = 0.001;
/** Over how many falls' length of the neckline a notched collar's stand dies out before the gorge. */
const TAPER = 1;
/**
 * How far a gorge's columns fall the gorge's one way rather than each square
 * to the gorge where it lies: all one way, they kept clear of each other but
 * the collar's end cut 5.6% off flat; each its own, they met and crossed.
 */
const GORGE_WAY = 0.5;
/** What is left of the stand along a gorge: the collar's fold there, a crease over its own thickness or so. */
const MIN_STAND = 0.006;
/** At most this many passes putting right a collar modelled through itself. */
const UNTANGLE_PASSES = 60;

/**
 * The cuts that make lapels: each front cut along its roll line, a plane
 * through the break (at the centre front, `break` below the neck point) and
 * the point where the roll line meets the neckline (`rollAt` of the way out
 * to the neck's side), square to the front. What lies between it and the
 * opening is taken off the front here and comes back, turned over, as the
 * lapel. Edges named `roll`.
 */
export function lapelCuts(lapels: GarmentLapels, L: BodyLandmarks, neck: { half: number; front: number }): ({ kind: 'plane'; name: string } & Omit<GarmentPlane, 'point' | 'z'> & { point: number[]; z?: [number, number] })[] {
  const o = { ...LAPEL_DEFAULTS, ...given(lapels) };
  const f = Math.min(0.98, Math.max(0.2, o.rollAt));
  const xr = f * neck.half, zr = L.hpsZ - neck.front * Math.sqrt(1 - f * f);
  const zb = Math.min(zr - 0.03, L.hpsZ - o.break);
  const dz = zr - zb;
  // Normal toward the opening (and up): the side cut away. Only up to the
  // neckline at zr (above it, further out, is the shoulder).
  return [1, -1].map((side) => ({
    kind: 'plane' as const, name: 'roll', point: [0, 0, zb], normal: [-side * dz, 0, xr], front: true,
    z: [zb, zr] as [number, number], x: (side > 0 ? [0, 1] : [-1, 0]) as [number, number],
  }));
}

export interface LapelBuilt {
  piece: AddOnPiece;
  /** The gorge: its top edge from the roll line out to where the notch begins (all of it, for a shawl), as local points. A collar's end is sewn along it. */
  gorge: number[];
}

/**
 * The lapels, one on each roll line run (`runs`, shell points). Each is the
 * front's own cloth past the roll line: laid out in the front's flat piece
 * on the far side of the line from it, `width` across at the top, its point
 * `peak` above square, its front edge back down to the break with a little
 * belly; started turned back over the front (each point folded across the
 * line onto the front, a layer off it, held from sinking into it or sliding).
 */
export function lapelPieces(lapels: GarmentLapels, runs: number[][], hostPanels: HostPanel[], wornPanels: HostPanel[], x: number[][], spacing: number): LapelBuilt[] {
  const o = { ...LAPEL_DEFAULTS, ...given(lapels) };
  const out: LapelBuilt[] = [];
  // A run through more than one panel (the two roll lines meeting at the
  // foot of the opening, cut to its point) is one per panel, each with the
  // point they share.
  const perPanel = runs.flatMap((run) => {
    const out: number[][] = [];
    let cur: number[] = [], k = -1;
    for (const g of run) {
      if (k >= 0 && wornPanels[k].particles.includes(g)) { cur.push(g); continue; }
      if (cur.length) out.push(cur);
      const last = cur[cur.length - 1];
      k = wornPanels.findIndex((p) => p.particles.includes(g) && (last === undefined || p.particles.includes(last)));
      if (k < 0) k = wornPanels.findIndex((p) => p.particles.includes(g));
      cur = last !== undefined && k >= 0 && wornPanels[k].particles.includes(last) ? [last, g] : [g];
    }
    if (cur.length) out.push(cur);
    return out;
  });
  for (const run0 of perPanel) {
    if (run0.length < 3) continue;
    const k = wornPanels.findIndex((p) => run0.every((g) => p.particles.includes(g)));
    if (k < 0) continue;
    const worn = wornPanels[k], host = hostPanels[k];
    const local0 = run0.map((g) => worn.particles.indexOf(g));
    // From the break (lowest up the flat piece) to the neckline.
    const flip = worn.uv[local0[0]][1] > worn.uv[local0[local0.length - 1]][1];
    const local = flip ? local0.slice().reverse() : local0;
    const q = local.map((l) => worn.uv[l]);
    // Out of the front: away from the triangles along the line.
    const onRun = new Set(local);
    const inner = [0, 0];
    let nIn = 0;
    for (let t = 0; t < worn.tris.length; t += 3) {
      const tri = [worn.tris[t], worn.tris[t + 1], worn.tris[t + 2]];
      if (!tri.some((i) => onRun.has(i))) continue;
      for (const i of tri) { inner[0] += worn.uv[i][0]; inner[1] += worn.uv[i][1]; nIn++; }
    }
    if (nIn === 0) continue;
    inner[0] /= nIn; inner[1] /= nIn;
    const q0 = q[0], qe = q[q.length - 1], A = Math.hypot(qe[0] - q0[0], qe[1] - q0[1]);
    if (A < 1e-12) continue;
    const ea = [(qe[0] - q0[0]) / A, (qe[1] - q0[1]) / A];
    let ew = [-ea[1], ea[0]];
    const mid = [(q0[0] + qe[0]) / 2, (q0[1] + qe[1]) / 2];
    if (ew[0] * (mid[0] - inner[0]) + ew[1] * (mid[1] - inner[1]) < 0) ew = [-ew[0], -ew[1]];
    // The top edge along the gorge line: the front's neckline run on past
    // the top of the roll line, as a tailor draws it, so the collar's neck
    // edge goes on from the neckline along the gorge without a corner (at a
    // corner, the fall walked off either side into itself). Out to `width`
    // from the roll line, raised by `peak`. Square to the roll line if the
    // neckline does not come into it from the front's side.
    const rLocal = local[local.length - 1];
    const edgeUse = new Map<string, number>();
    for (let t = 0; t < worn.tris.length; t += 3) for (let e = 0; e < 3; e++) {
      const a = worn.tris[t + e], b = worn.tris[t + ((e + 1) % 3)], key = a < b ? `${a},${b}` : `${b},${a}`;
      edgeUse.set(key, (edgeUse.get(key) ?? 0) + 1);
    }
    // The neckline's way into the top of the roll line, taken over a span of
    // it (a third of the lapel's width, along its outline) rather than from
    // its last edge, and turned no further than GORGE_TURN from square to the
    // roll line: a lowered neckline comes into it nearly along it, and run on
    // that way one gorge went 12 cm down the front (its reach out the width
    // over a third of its length) while the other, just under the old
    // threshold, went square; the collar's end down the long one folded
    // through itself.
    const boundary = new Map<number, number[]>();
    for (const [key, count] of edgeUse) {
      if (count !== 1) continue;
      const [a, b] = key.split(',').map(Number);
      boundary.set(a, [...(boundary.get(a) ?? []), b]);
      boundary.set(b, [...(boundary.get(b) ?? []), a]);
    }
    const span = o.width / 3;
    let gorgeDir = ew, bestOut = 0;
    for (const first of boundary.get(rLocal) ?? []) {
      if (onRun.has(first)) continue;
      let prev = rLocal, cur = first, walked = Math.hypot(worn.uv[cur][0] - qe[0], worn.uv[cur][1] - qe[1]);
      while (walked < span) {
        const next = (boundary.get(cur) ?? []).find((c) => c !== prev && !onRun.has(c));
        if (next === undefined) break;
        walked += Math.hypot(worn.uv[next][0] - worn.uv[cur][0], worn.uv[next][1] - worn.uv[cur][1]);
        prev = cur; cur = next;
      }
      const d = [qe[0] - worn.uv[cur][0], qe[1] - worn.uv[cur][1]];
      const out = d[0] * ew[0] + d[1] * ew[1], up = d[0] * ea[0] + d[1] * ea[1], cos = out / (Math.hypot(out, up) || 1);
      if (out <= 0 || cos <= bestOut) continue;
      bestOut = cos;
      const turn = Math.max(-GORGE_TURN, Math.min(GORGE_TURN, Math.atan2(up, out)));
      gorgeDir = [ew[0] * Math.cos(turn) + ea[0] * Math.sin(turn), ew[1] * Math.cos(turn) + ea[1] * Math.sin(turn)];
    }
    const reachOut = o.width / (gorgeDir[0] * ew[0] + gorgeDir[1] * ew[1]);
    // Outline round the piece: up the roll line (the front's own points, a
    // segment each), across the top to the point, back down the front edge.
    const tip: [number, number] = [qe[0] + gorgeDir[0] * reachOut + ea[0] * o.peak, qe[1] + gorgeDir[1] * reachOut + ea[1] * o.peak];
    const belly = Math.min(0.008, 0.08 * o.width);
    const frontEdge: [number, number][] = [];
    for (let i = 0; i <= 8; i++) {
      const s = i / 8, b = belly * 4 * s * (1 - s);
      frontEdge.push([tip[0] + (q0[0] - tip[0]) * s + ew[0] * b, tip[1] + (q0[1] - tip[1]) * s + ew[1] * b]);
    }
    const edges = [
      ...q.slice(0, -1).map((p, i) => ({ id: `roll${i}`, pts: [p as [number, number], q[i + 1] as [number, number]] })),
      { id: 'top', pts: [qe as [number, number], tip] },
      { id: 'front', pts: frontEdge },
    ];
    const counts = Object.fromEntries(q.slice(0, -1).map((_, i) => [`roll${i}`, 1]));
    const m = meshOutline(edges, Math.min(spacing, o.width / 4), counts);
    // Shared with the front along the roll line.
    const shared = q.map((_, i) => ({ local: i < q.length - 1 ? m.edgeVerts[`roll${i}`][0] : m.edgeVerts.top[0], particle: host.particles[local[i]] }));
    const sharedAt = new Map(shared.map((s) => [s.local, s.particle]));
    // Each point folded across the roll line (the nearest of its segments,
    // run on past its ends) onto the front, a layer off it.
    const fold = (u: number[]) => {
      let best = { d: Infinity, r: u };
      for (let i = 0; i + 1 < q.length; i++) {
        const a = q[i], b = q[i + 1], t = [b[0] - a[0], b[1] - a[1]], tl = Math.hypot(t[0], t[1]) || 1;
        let f = ((u[0] - a[0]) * t[0] + (u[1] - a[1]) * t[1]) / (tl * tl);
        if (i > 0) f = Math.max(0, f);
        if (i + 2 < q.length) f = Math.min(1, f);
        const foot = [a[0] + t[0] * f, a[1] + t[1] * f], d = Math.hypot(u[0] - foot[0], u[1] - foot[1]);
        if (d < best.d) best = { d, r: [2 * foot[0] - u[0], 2 * foot[1] - u[1]] };
      }
      return best.r;
    };
    const tacks: AddOnTack[] = [], start: number[][] = [];
    m.uv.forEach((u, i) => {
      const p = sharedAt.get(i);
      if (p !== undefined) { start.push(x[p].slice()); return; }
      const { tack, at: pos } = flatTack(host, fold(u), x, LAPEL_OFF, true, i);
      tacks.push(tack);
      start.push(pos);
    });
    const ids = (id: string) => m.edgeVerts[id];
    const outline = edges.flatMap((e) => ids(e.id).slice(0, -1));
    // From the break round its own edges to the top of the roll line: what replaces the roll line in the front's outline.
    const joinPath = [...ids('front').slice().reverse(), ...ids('top').slice(0, -1).reverse()];
    // The gorge: the top edge but its last `notch` (to the point), at least its first segment.
    const top = ids('top'), topLen = Math.hypot(tip[0] - qe[0], tip[1] - qe[1]);
    const gorge = o.shawl ? top : top.filter((l, i) => i < 2 || Math.hypot(m.uv[l][0] - qe[0], m.uv[l][1] - qe[1]) <= topLen - o.notch + 1e-9);
    out.push({
      piece: { name: `lapel${host.name.endsWith('R') ? 'R' : 'L'}`, rgba: [0, 0, 0, 1], uv: m.uv, tris: m.tris, outline, start, tacks, shared, pressed: true, joinPanel: host.name, joinPath },
      gorge,
    });
  }
  return out;
}

/** How steeply a folded collar's fall heads down over the garment at least: the fall of its way, rise over run. */
const FALL_DOWN = 0.15;

/**
 * `d` turned within the surface (normal `n`) as little as it takes to head
 * down by FALL_DOWN at least (steepest down, where the surface is too level
 * for that); with `keepTo`, turned whichever way keeps nearer it.
 */
function downhill(d: V3, n: V3, keepTo?: V3): V3 {
  const t1 = unit(sub(d, n.map((v) => v * dot(d, n))));
  const zMax = -FALL_DOWN / Math.hypot(1, FALL_DOWN);
  if (t1[2] <= zMax) return t1;
  const t2 = unit(cross(n, t1));
  const a = t1[2], b = t2[2], R = Math.hypot(a, b), phi = Math.atan2(b, a);
  const turn = (th: number) => add(t1.map((v) => v * Math.cos(th)), t2, Math.sin(th));
  if (R <= -zMax) return turn(phi + Math.PI);
  const al = Math.acos(zMax / R), wrap = (x: number) => Math.atan2(Math.sin(x), Math.cos(x));
  const th1 = wrap(phi + al), th2 = wrap(phi - al);
  if (keepTo) return dot(turn(th1), keepTo) >= dot(turn(th2), keepTo) ? turn(th1) : turn(th2);
  return turn(Math.abs(th1) < Math.abs(th2) ? th1 : th2);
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

/**
 * A collar's grid (`n` columns of `rows` points) modelled through itself,
 * put right: each point of an edge through a triangle it is not on, and the
 * triangle's corners, drawn halfway toward the mean of its neighbours along
 * its row and column and set down by `place` (which keeps what lies on the
 * garment on it; undefined, the point stays: the neck row, a shared point),
 * until nothing crosses. Where the run turns in on itself (the neckline into
 * a lapel's gorge, folded back with the lapel), the falls either side met
 * inside the turn and crossed, by a hair or a row, however each was turned.
 */
function untangleGrid(grid: V3[], n: number, rows: number, place: (v: number, q: V3) => V3 | undefined) {
  const id = (i: number, j: number) => i * rows + j;
  const tris: number[] = [];
  for (let i = 0; i + 1 < n; i++) for (let j = 0; j + 1 < rows; j++) { const a = id(i, j), b = id(i + 1, j); tris.push(a, b, b + 1, a, b + 1, a + 1); }
  const edges: number[] = [];
  for (let i = 0; i < n; i++) for (let j = 0; j < rows; j++) {
    if (j + 1 < rows) edges.push(id(i, j), id(i, j + 1));
    if (i + 1 < n) { edges.push(id(i, j), id(i + 1, j)); if (j + 1 < rows) edges.push(id(i, j), id(i + 1, j + 1)); }
  }
  const nt = tris.length / 3, tb = new Float64Array(6 * nt);
  const order = new Int32Array(nt);
  const sortedMinX = new Float64Array(nt);
  const sortedMaxX = new Float64Array(nt);
  const sortedPrefixMaxX = new Float64Array(nt);
  for (let it = 0; it < UNTANGLE_PASSES; it++) {
    for (let t = 0; t < nt; t++) {
      const p0 = grid[tris[3 * t]], p1 = grid[tris[3 * t + 1]], p2 = grid[tris[3 * t + 2]];
      const x0 = p0[0], x1 = p1[0], x2 = p2[0];
      const y0 = p0[1], y1 = p1[1], y2 = p2[1];
      const z0 = p0[2], z1 = p1[2], z2 = p2[2];
      const o = 6 * t;
      tb[o] = x0 < x1 ? (x0 < x2 ? x0 : x2) : (x1 < x2 ? x1 : x2);
      tb[o + 1] = y0 < y1 ? (y0 < y2 ? y0 : y2) : (y1 < y2 ? y1 : y2);
      tb[o + 2] = z0 < z1 ? (z0 < z2 ? z0 : z2) : (z1 < z2 ? z1 : z2);
      tb[o + 3] = x0 > x1 ? (x0 > x2 ? x0 : x2) : (x1 > x2 ? x1 : x2);
      tb[o + 4] = y0 > y1 ? (y0 > y2 ? y0 : y2) : (y1 > y2 ? y1 : y2);
      tb[o + 5] = z0 > z1 ? (z0 > z2 ? z0 : z2) : (z1 > z2 ? z1 : z2);
      order[t] = t;
    }
    order.sort((a, b) => tb[6 * a] - tb[6 * b]);
    let prefMax = -Infinity;
    for (let i = 0; i < nt; i++) {
      const t = order[i], o = 6 * t;
      sortedMinX[i] = tb[o];
      const mx = tb[o + 3];
      sortedMaxX[i] = mx;
      if (mx > prefMax) prefMax = mx;
      sortedPrefixMaxX[i] = prefMax;
    }
    const hit = new Set<number>();
    for (let e = 0; e < edges.length; e += 2) {
      const a = edges[e], b = edges[e + 1], pa = grid[a], pb = grid[b];
      const lo0 = pa[0] < pb[0] ? pa[0] : pb[0], hi0 = pa[0] < pb[0] ? pb[0] : pa[0];
      const lo1 = pa[1] < pb[1] ? pa[1] : pb[1], hi1 = pa[1] < pb[1] ? pb[1] : pa[1];
      const lo2 = pa[2] < pb[2] ? pa[2] : pb[2], hi2 = pa[2] < pb[2] ? pb[2] : pa[2];
      // Binary search for the first triangle with minX > hi0 (upper bound).
      let lo = 0, hi = nt;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (sortedMinX[mid] <= hi0) lo = mid + 1; else hi = mid;
      }
      for (let i = lo - 1; i >= 0; i--) {
        if (sortedPrefixMaxX[i] < lo0) break;
        if (sortedMaxX[i] < lo0) continue;
        const t = order[i], o = 6 * t;
        if (tb[o + 4] < lo1 || tb[o + 1] > hi1 || tb[o + 5] < lo2 || tb[o + 2] > hi2) continue;
        const x = tris[3 * t], y = tris[3 * t + 1], z = tris[3 * t + 2];
        if (x === a || y === a || z === a || x === b || y === b || z === b) continue;
        if (segThroughTri(pa, pb, grid[x], grid[y], grid[z])) { hit.add(a); hit.add(b); hit.add(x); hit.add(y); hit.add(z); }
      }
    }
    if (!hit.size) return;
    const was = grid.map((q) => q.slice());
    for (const v of hit) {
      const i = Math.floor(v / rows), j = v % rows;
      const nb = [[i - 1, j], [i + 1, j], [i, j - 1], [i, j + 1]].filter(([a, b]) => a >= 0 && a < n && b >= 0 && b < rows).map(([a, b]) => was[id(a, b)]);
      const mean = nb.reduce((acc, q) => add(acc, q, 1 / nb.length), [0, 0, 0]);
      const q = place(v, add(was[v].map((c) => c * 0.5), mean, 0.5));
      if (q) grid[v] = q;
    }
  }
}

/** The form round the neck: its section at a height, memoised (each is a lookup through the torso's rows). */
function neckOf(form: BodyFormMeasurements) {
  const memo = new Map<number, { centreY: number; radii: number[] }>();
  const sec = (z: number) => {
    const key = Math.round(z * 2000);
    let s = memo.get(key);
    if (!s) { s = bodyFormSection(form, key / 2000); memo.set(key, s); }
    return s;
  };
  return {
    centreY: (z: number) => sec(z).centreY,
    /** Radius at angle th (0 at +x, toward +y). */
    radius: (z: number, th: number) => {
      const r = sec(z).radii, n = r.length, f = ((((th / (2 * Math.PI)) % 1) + 1) % 1) * n, i = Math.floor(f), t = f - i;
      return r[i % n] * (1 - t) + r[(i + 1) % n] * t;
    },
  };
}

/** Nearest points on a set of triangles, and the surface's normal there. */
function surfaceOf(points: number[][], tris: number[], normals: number[][]) {
  const cell = 0.03, key = (i: number, j: number, k: number) => ((i + 1024) * 2048 + (j + 1024)) * 2048 + (k + 1024);
  const buckets = new Map<number, number[]>();
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  let maxR = 0;
  for (let t = 0; t < tris.length; t += 3) {
    const a = points[tris[t]], b = points[tris[t + 1]], c = points[tris[t + 2]];
    const cx = (a[0] + b[0] + c[0]) / 3, cy = (a[1] + b[1] + c[1]) / 3, cz = (a[2] + b[2] + c[2]) / 3;
    const r = Math.max(len(sub(a, [cx, cy, cz])), len(sub(b, [cx, cy, cz])), len(sub(c, [cx, cy, cz])));
    if (r > maxR) maxR = r;
    const ci = [Math.floor(cx / cell), Math.floor(cy / cell), Math.floor(cz / cell)];
    for (let q = 0; q < 3; q++) { lo[q] = Math.min(lo[q], ci[q]); hi[q] = Math.max(hi[q], ci[q]); }
    const kk = key(ci[0], ci[1], ci[2]), list = buckets.get(kk);
    if (list) list.push(t); else buckets.set(kk, [t]);
  }
  const margin = maxR + cell * Math.SQRT2;
  return (p: V3): { p: V3; n: V3 } => {
    let best = { d: Infinity, p, n: [0, 0, 1] };
    const qTmp = [0, 0, 0];
    const test = (t: number) => {
      const a = points[tris[t]], b = points[tris[t + 1]], c = points[tris[t + 2]];
      closestOnTri(p[0], p[1], p[2], a, b, c, qTmp);
      const d = Math.hypot(qTmp[0] - p[0], qTmp[1] - p[1], qTmp[2] - p[2]);
      if (d < best.d) {
        const ab = sub(b, a), ac = sub(c, a), aq = sub(qTmp, a);
        const d1 = dot(ab, aq), d2 = dot(ac, aq), d3 = dot(ab, ab), d4 = dot(ab, ac), d5 = dot(ac, ac), den = d3 * d5 - d4 * d4;
        const v = den > 1e-14 ? Math.max(0, Math.min(1, (d5 * d1 - d4 * d2) / den)) : 0;
        const w = den > 1e-14 ? Math.max(0, Math.min(1 - v, (d3 * d2 - d4 * d1) / den)) : 0;
        const na = normals[tris[t]], nb = normals[tris[t + 1]], nc = normals[tris[t + 2]];
        best = { d, p: [qTmp[0], qTmp[1], qTmp[2]], n: unit([0, 1, 2].map((k) => na[k] * (1 - v - w) + nb[k] * v + nc[k] * w)) };
      }
    };
    const ci = p.map((v) => Math.floor(v / cell));
    const maxRing = Math.max(Math.abs(lo[0] - ci[0]), Math.abs(hi[0] - ci[0]), Math.abs(lo[1] - ci[1]), Math.abs(hi[1] - ci[1]), Math.abs(lo[2] - ci[2]), Math.abs(hi[2] - ci[2]));
    for (let r = 0; r <= maxRing; r++) {
      // Any centroid at L_infinity ring >= r lies outside [-r+1..r]^3 * cell, so its Euclidean distance
      // to p in cell ci is at least (r - 1) * cell; subtract `margin` for centroid cell rounding + triangle radius.
      if (r > 1 && best.d < (r - 1) * cell - margin) break;
      const k0 = Math.max(-r, lo[2] - ci[2]), k1 = Math.min(r, hi[2] - ci[2]);
      for (let i = Math.max(-r, lo[0] - ci[0]); i <= Math.min(r, hi[0] - ci[0]); i++) {
        for (let j = Math.max(-r, lo[1] - ci[1]); j <= Math.min(r, hi[1] - ci[1]); j++) {
          const side = Math.abs(i) === r || Math.abs(j) === r;
          for (let k = side ? k0 : -r; k <= (side ? k1 : r); k += side || r === 0 ? 1 : 2 * r) {
            if (k < k0 || k > k1) continue;
            for (const t of buckets.get(key(ci[0] + i, ci[1] + j, ci[2] + k)) ?? []) test(t);
          }
        }
      }
    }
    if (!Number.isFinite(best.d)) for (let t = 0; t < tris.length; t += 3) test(t);
    return { p: best.p, n: best.n };
  };
}

export interface CollarContext {
  /** The garment's points as modelled (the form's frame), its triangles, and its outward normals there. */
  points: number[][];
  tris: number[];
  normals: number[][];
  form: BodyFormMeasurements;
  /** The form's frame to the world's and back, as the particles are placed. */
  toWorld: (p: number[]) => number[];
  fromWorld: (p: number[]) => number[];
  /** Particles where they start (world), and the garment's outward normal at a shell point (world). */
  x: number[][];
  worldNormal: (i: number) => number[];
  spacing: number;
  /** The garment's own room off the body for the layer it is worn as (garmentPlan's restOff): its stand keeps it off the neck too, for what is worn under it. */
  room?: number;
  /** Lapels the collar meets: its end is sewn along each one's gorge, and its fall over them stands a layer further off. */
  lapels: LapelBuilt[];
  /** A panel's shell points, by name (which neckline points a shawl's half shares with its front), and where one lies in its flat piece. */
  panelPoints: (name: string) => Set<number>;
  panelUv: (name: string, shellPoint: number) => number[] | undefined;
  /** The garment's colour, the collar's unless it has its own. */
  colour: number[];
  /**
   * Where the collar is modelled is not where it starts (a garment modelled
   * lifted by its hang, let down after): its pieces moved from one to the
   * other, and the garment's particles where it starts. The collar is put
   * right where it starts, last; put right where it was modelled and then
   * let down, a shawl's folded tip, its columns let down a millimetre apart,
   * went through itself again.
   */
  letDown?: (pieces: AddOnPiece[]) => void;
  startX?: number[][];
}

/** Where a collar column's neck point is: a garment particle, or an earlier add-on's point. */
type NeckRef = { particle?: number; piece?: string; at?: number };
interface NeckPoint { pos: V3; ref: NeckRef; shell?: number; lapel?: LapelBuilt }

/** Least-squares rigid fit of 2D points `a` onto `b` (mirrored first, if `mirror`), as a map. */
function fit2(a: number[][], b: number[][], mirror: boolean): (p: number[]) => number[] {
  if (!a.length || !b.length) return (p) => p.slice();
  const ca = [0, 1].map((k) => a.reduce((s, p) => s + p[k], 0) / a.length), cb = [0, 1].map((k) => b.reduce((s, p) => s + p[k], 0) / b.length);
  const best = [mirror ? -1 : 1].map((m) => {
    let sc = 0, ss = 0;
    a.forEach((p, i) => { const u = [(p[0] - ca[0]) * m, p[1] - ca[1]], v = [b[i][0] - cb[0], b[i][1] - cb[1]]; sc += u[0] * v[0] + u[1] * v[1]; ss += u[0] * v[1] - u[1] * v[0]; });
    const th = Math.atan2(ss, sc), c = Math.cos(th), s = Math.sin(th);
    const map = (p: number[]) => { const u = [(p[0] - ca[0]) * m, p[1] - ca[1]]; return [cb[0] + c * u[0] - s * u[1], cb[1] + s * u[0] + c * u[1]]; };
    return { map, err: a.reduce((e, p, i) => { const q = map(p); return e + (q[0] - b[i][0]) ** 2 + (q[1] - b[i][1]) ** 2; }, 0) };
  })[0];
  return best.map;
}

/**
 * A collar along the neckline `run` (shell points in order; `closed` round
 * a neckline with no opening, cut at the centre front), run on at either end
 * along the gorge of a lapel there: its neck edge is the neckline's points
 * and the gorge's, so it is sewn to both (the gorge seam) by sharing them.
 * Columns at those points; rows up the stand, then over the roll line and
 * down the fall: over the stand a layer off it, then on along the garment's
 * surface away from the neck (away from the lapel, along a gorge). Toward its
 * ends the fall's outer rows reach on past them by `point` (a pointed collar)
 * and are drawn back round the corner by `round` (a Peter Pan collar).
 * Flattened as modelled; started there; pressed so.
 *
 * With `shawl` lapels it is no piece of its own: it narrows along each gorge
 * to the lapel's point, is cut at the centre back into halves sewn together
 * there, and each half is cut in one with its front, as the lapel is.
 */
export function collarPieces(collar: GarmentCollar, run0: number[], closed: boolean, ctx: CollarContext, suffix = '', shawl = false): AddOnPiece[] {
  const o = { ...COLLAR_DEFAULTS, ...(shawl ? { round: 0.6 * (collar.fall ?? COLLAR_DEFAULTS.fall) } : {}), ...given(collar) };
  const hBack = Math.max(0, o.stand), hFront = Math.max(0, o.standFront ?? o.stand), F = Math.max(0, o.fall);
  const hMax = Math.max(hBack, hFront);
  if (run0.length < 3 || hMax + F < 0.005) return [];
  const P0 = ctx.points;
  // Round a closed neckline: open at the front (least y), its two ends at the same point.
  let run = run0;
  if (closed) {
    let i0 = 0;
    run0.forEach((g, i) => { if (P0[g][1] < P0[run0[i0]][1]) i0 = i; });
    run = [...run0.slice(i0), ...run0.slice(0, i0), run0[i0]];
  }
  let neckPts: NeckPoint[] = run.map((g) => ({ pos: P0[g], ref: { particle: g }, shell: g }));
  // On along a lapel's gorge at either end (the lapel whose roll line starts nearest).
  if (!closed) {
    const gorgeAt = (end: V3) => {
      let best: { l: LapelBuilt; d: number } | null = null;
      for (const l of ctx.lapels) { const d = len(sub(ctx.fromWorld(l.piece.start[l.gorge[0]]), end)); if (d < 0.06 && (!best || d < best.d)) best = { l, d }; }
      return best ? best.l.gorge.map((at) => ({ pos: ctx.fromWorld(best!.l.piece.start[at]), ref: { piece: best!.l.piece.name, at }, lapel: best!.l })) : [];
    };
    neckPts = [...gorgeAt(neckPts[0].pos).reverse(), ...neckPts, ...gorgeAt(neckPts[neckPts.length - 1].pos)];
  }
  // Columns at those points, but not at points crowded closer than half the
  // usual spacing (where a cut crossed near a seam, or the neckline's end
  // beside the roll line's): a column there makes slivers the collar strains
  // across. The neck edge still runs through every column's point; the one
  // passed over lies on the seam. A gorge's own points are all kept.
  {
    const seg = neckPts.slice(1).map((q, i) => len(sub(q.pos, neckPts[i].pos))).sort((a, b) => a - b);
    const min = 0.5 * (seg[seg.length >> 1] ?? 0), last = neckPts[neckPts.length - 1];
    const kept = [neckPts[0]];
    for (let i = 1; i < neckPts.length - 1; i++) {
      const q = neckPts[i];
      if (q.lapel || (len(sub(q.pos, kept[kept.length - 1].pos)) >= min && len(sub(q.pos, last.pos)) >= min && !(neckPts[i + 1].lapel && len(sub(q.pos, neckPts[i + 1].pos)) < min))) kept.push(q);
    }
    kept.push(last);
    neckPts = kept;
  }
  const neck = neckOf(ctx.form);
  // Only the garment within the collar's reach of the neckline is looked at.
  const reachOut = hMax + F + 0.04, near: number[] = [];
  for (let t = 0; t < ctx.tris.length; t += 3) {
    const c = [0, 1, 2].map((k) => (P0[ctx.tris[t]][k] + P0[ctx.tris[t + 1]][k] + P0[ctx.tris[t + 2]][k]) / 3);
    if (neckPts.some(({ pos }) => Math.abs(pos[0] - c[0]) < reachOut && Math.abs(pos[1] - c[1]) < reachOut && Math.abs(pos[2] - c[2]) < reachOut)) near.push(ctx.tris[t], ctx.tris[t + 1], ctx.tris[t + 2]);
  }
  const onSurface = surfaceOf(P0, near, ctx.normals);
  const P = neckPts.map((q) => q.pos);
  // Which way is off the neck edge, over the garment: from a neckline point
  // toward the middle of the garment's triangles round it; from a gorge
  // point, as from the neckline's end beside it (the collar's end lies on
  // over the lapel as it lies off the neckline's end: away from the lapel's
  // middle, it ran into the opening and the collar's own neckline part).
  const beside = new Map<number, V3>();
  {
    const onRun = new Set(neckPts.map((q) => q.shell).filter((g): g is number => g !== undefined));
    for (let t = 0; t < near.length; t += 3) {
      const tri = [near[t], near[t + 1], near[t + 2]];
      const c = [0, 1, 2].map((k) => (P0[tri[0]][k] + P0[tri[1]][k] + P0[tri[2]][k]) / 3);
      for (const g of tri) if (onRun.has(g)) beside.set(g, add(beside.get(g) ?? [0, 0, 0], sub(c, P0[g])));
    }
  }
  const offNeck = (i: number): V3 | undefined => {
    let k = i;
    while (neckPts[k] && neckPts[k].shell === undefined) k += i < neckPts.length / 2 ? 1 : -1;
    return neckPts[k]?.shell !== undefined ? beside.get(neckPts[k].shell!) : undefined;
  };
  const n = neckPts.length;
  const arc = [0];
  for (let i = 1; i < n; i++) arc.push(arc[i - 1] + len(sub(P[i], P[i - 1])));
  const total = arc[n - 1];
  // The centre back: where the neckline crosses the middle (x = 0) behind the
  // neck. Half its length round is only that when the run is symmetric, and
  // run on along two lapels' gorges it is not (the seam stood 1.5-4 cm off).
  let cbArc = total / 2;
  {
    let best = Infinity;
    for (let i = 1; i < n; i++) {
      const a = P[i - 1], b = P[i];
      if (a[0] * b[0] > 0 || a[1] + b[1] < 2 * neck.centreY((a[2] + b[2]) / 2)) continue;
      const f = Math.abs(a[0]) / Math.max(1e-12, Math.abs(a[0]) + Math.abs(b[0])), s = arc[i - 1] + f * (arc[i] - arc[i - 1]);
      if (Math.abs(s - total / 2) < best) { best = Math.abs(s - total / 2); cbArc = s; }
    }
  }
  // The run's way at a column, over a fall's length of it: where the run
  // turns sharply (a gorge off the neckline), frames from the next point
  // only fanned the fall's rows through each other on the inside of the
  // turn, as any offset curve past its radius does.
  const SPAN = Math.max(0.01, F);
  const tangent = (i: number) => {
    let j0 = i, j1 = i;
    while (j0 > 0 && arc[i] - arc[j0] < SPAN / 2) j0--;
    while (j1 < n - 1 && arc[j1] - arc[i] < SPAN / 2) j1++;
    return unit(sub(P[Math.max(j1, Math.min(n - 1, i + 1))], P[Math.min(j0, Math.max(0, i - 1))]));
  };
  // Along the gorges (a shawl's), how far from the roll line toward the lapel's point, 0 to 1.
  const gorgeFrac = neckPts.map((q, i) => {
    if (!q.lapel) return 0;
    const g = q.lapel.gorge, r = neckPts.findIndex((c) => c.lapel === q.lapel && c.ref.at === g[0]), e = neckPts.findIndex((c) => c.lapel === q.lapel && c.ref.at === g[g.length - 1]);
    return r >= 0 && e >= 0 && Math.abs(arc[e] - arc[r]) > 1e-9 ? Math.abs(arc[i] - arc[r]) / Math.abs(arc[e] - arc[r]) : 0;
  });
  // A point on the neckline by arc length, run on along its end tangents past its ends (then back onto the garment).
  const alongNeck = (s: number): V3 => {
    if (s <= 0) return onSurface(add(P[0], tangent(0), s)).p;
    if (s >= total) return onSurface(add(P[n - 1], tangent(n - 1), s - total)).p;
    let i = 1;
    while (i < n - 1 && arc[i] < s) i++;
    const f = (s - arc[i - 1]) / Math.max(1e-12, arc[i] - arc[i - 1]);
    return add(P[i - 1], sub(P[i], P[i - 1]), f);
  };
  // Walks `dist` over the garment from `p`, setting off along `d`.
  const walk = (p: V3, d: V3, dist: number): { p: V3; n: V3 } => {
    let cur = onSurface(p), dir = d, left = dist;
    for (let it = 0; it < 400 && left > 1e-6; it++) {
      const step = Math.min(0.005, left);
      const nxt = onSurface(add(cur.p, dir, step));
      const moved = sub(nxt.p, cur.p), l = len(moved);
      if (l < 1e-7) break;
      dir = unit(moved);
      left -= l;
      cur = nxt;
    }
    return cur;
  };

  // Run on along a lapel's gorge (a notched collar's, or a shawl's) the stand dies out, as
  // the collar's roll line runs on into the lapel's: the collar lies there
  // turned back with the lapel, its fall over a crease of a stand. The gorge is the neckline folded
  // back across the roll line, so the run turns back on itself where it
  // meets the neckline; stood up along it, the stand's ribbon and the fall
  // off the neckline's end were modelled through each other (57 crossings on
  // a notched jacket's collar). Down to that crease (MIN_STAND) over a fall's
  // length of the neckline before the gorge: to nothing, the stand's rows lay
  // on one point, and a column all fall beside one folded over its stand crossed it.
  // A shawl's too: stood its full height along its gorges (narrowed only
  // toward the lapel's point), its default (a 3 cm stand) started with
  // 84-124 edges through itself, no smoothing after could put it right.
  const gorgeArcs = neckPts.flatMap((q, i) => (!q.lapel && (neckPts[i - 1]?.lapel || neckPts[i + 1]?.lapel) ? [arc[i]] : []));
  const standOnGorge = (i: number) => {
    if (neckPts[i].lapel) return 0;
    if (!gorgeArcs.length) return 1;
    const d = Math.min(...gorgeArcs.map((s) => Math.abs(arc[i] - s))), f = Math.min(1, d / Math.max(0.01, TAPER * F));
    return f * f * (3 - 2 * f);
  };
  // Each gorge's way off it: square to its chord, in the garment, away from its lapel.
  const gorgeWay = new Map<LapelBuilt, V3>();
  for (const l of new Set(neckPts.map((q) => q.lapel).filter((q): q is LapelBuilt => !!q))) {
    const idx = neckPts.map((q, i) => (q.lapel === l ? i : -1)).filter((i) => i >= 0);
    const a = P[idx[0]], b = P[idx[idx.length - 1]], c = unit(sub(b, a));
    const nm = onSurface(add(a, sub(b, a), 0.5)).n;
    let w = unit(cross(nm, c));
    const mid = l.piece.start.reduce((acc, q) => add(acc, ctx.fromWorld(q), 1 / l.piece.start.length), [0, 0, 0]);
    if (dot(w, sub(mid, add(a, sub(b, a), 0.5))) > 0) w = w.map((v) => -v);
    gorgeWay.set(l, w);
  }
  // Which side of the run each column's fall goes: off the neck at the centre
  // back, and from there on round each way the side its neighbour's went.
  // Each told by its own way off the neck, an end column (an opening's, at
  // the centre front; a gorge's, whose way off the neck runs nearly along
  // it) could take the other side from its neighbour and fold the collar's
  // end through itself.
  const lapelOf = (i: number) => (!shawl ? neckPts[i].lapel : undefined);
  const sideOf = new Array<number>(n).fill(1);
  {
    const raw = P.map((p, i) => unit(cross(onSurface(p).n, tangent(i))));
    let c0 = 0;
    for (let i = 0; i < n; i++) if (Math.abs(arc[i] - cbArc) < Math.abs(arc[c0] - cbArc)) c0 = i;
    const ref = offNeck(c0) ?? sub([Math.cos(Math.atan2(P[c0][1] - neck.centreY(P[c0][2]), P[c0][0])), Math.sin(Math.atan2(P[c0][1] - neck.centreY(P[c0][2]), P[c0][0])), 0], [0, 0, 1]);
    sideOf[c0] = dot(raw[c0], ref) < 0 ? -1 : 1;
    for (const dir of [1, -1]) for (let i = c0 + dir; i >= 0 && i < n; i += dir) {
      if (lapelOf(i)) continue;
      const prev = i - dir;
      sideOf[i] = dot(raw[i], raw[prev].map((v) => v * sideOf[prev])) < 0 ? -1 : 1;
    }
  }
  const nS = hMax > 0 ? Math.max(1, Math.round(hMax / 0.01)) : 0, nF = F > 0 ? Math.max(1, Math.round(F / 0.01)) : 0;
  const rows = nS + nF + 1;
  const Lb = Math.max(0.04, 2 * Math.abs(o.point), 1.5 * o.round);
  const grid: V3[] = [];
  const onGarment: boolean[] = [];
  for (let i = 0; i < n; i++) {
    const p = P[i], t = tangent(i);
    // The stand from the centre back's height to the fronts'; a shawl's
    // whole collar narrowing along each gorge to two fifths at the lapel's
    // point, its corner rounded off there; along a gorge, the stand a crease.
    const spanDen = Math.max(1e-12, arc[i] < cbArc ? cbArc : total - cbArc);
    const toFront = Math.min(1, Math.abs(arc[i] - cbArc) / spanDen), ease = toFront * toFront * (3 - 2 * toFront);
    const narrow = shawl ? 1 - 0.6 * gorgeFrac[i] : 1;
    const hFull = (hBack + (hFront - hBack) * ease) * narrow;
    const h = hFull <= 0 ? hFull : Math.max(Math.min(hFull, MIN_STAND), hFull * standOnGorge(i)), Fi = F * narrow;
    const th = Math.atan2(p[1] - neck.centreY(p[2]), p[0]);
    const rhat = [Math.cos(th), Math.sin(th), 0];
    const rP = Math.hypot(p[0], p[1] - neck.centreY(p[2]));
    // Up the neck, leaning in toward it no more than STAND_LEAN, and kept
    // off it. A stand drawn in hard to the neck is a cone whose top is much
    // shorter than its neck edge, and the fall, folded over it, would then
    // have to be shorter still where it comes down: no flat piece does that.
    // (An outer layer's collar stays outside an inner one's: its neckline is.)
    // Kept off the neck by the room its layer leaves, as the rest of the
    // garment is: 7 mm off whatever its layer, a puffer's (worn over a
    // neckerchief, 12 mm off the neck) was modelled inside it and crushed.
    const clear = (ctx.room ?? 0.004) + STAND_CLEAR;
    let top = p.slice();
    if (h > 0) {
      let z1 = p[2] + h;
      for (let it = 0; it < 4; it++) {
        const r1 = Math.max(neck.radius(z1, th) + clear, rP - STAND_LEAN * h), cy = neck.centreY(z1);
        top = [r1 * Math.cos(th), cy + r1 * Math.sin(th), z1];
        const across = Math.hypot(top[0] - p[0], top[1] - p[1]);
        z1 = p[2] + Math.sqrt(Math.max(0.25 * h * h, h * h - across * across));
      }
    }
    const S = sub(top, p);
    const nP = onSurface(p).n;
    let away = unit(cross(nP, t));
    const lapelHere = lapelOf(i);
    // Along a gorge, off it on the side away from the lapel, as the collar
    // lies beside its lapel.
    if (lapelHere) {
      // Halfway to the gorge's one way off it, square to the gorge as a
      // whole (GORGE_WAY): each square to the gorge where it is, on the
      // garment's curve, they came together and crossed short of the collar's edge.
      const g = gorgeWay.get(lapelHere)!;
      if (dot(away, g) < 0) away = away.map((v) => -v);
      const proj = sub(g, nP.map((v) => v * dot(g, nP))), w = GORGE_WAY;
      if (len(proj) > 1e-6) away = unit(add(away.map((v) => v * (1 - w)), unit(proj), w));
    } else if (sideOf[i] < 0) away = away.map((v) => -v);
    // Along a sloped gorge (or the neckline corner turning onto it) on a folded
    // collar, perpendicular-to-gorge points uphill onto the shoulder: keep the
    // fall headed slightly downward so it folds below the roll line without
    // turning down into the lapel.
    // Off the neckline, turned within the garment's surface as little as that
    // takes (downhill): tipped down and projected back onto a sloping shoulder
    // it climbed again. Off a gorge it sets off square to the gorge as before
    // (turned to head down, its first rows lay through the stand beside it).
    // Then down all the way over the garment, turned off a gorge the way away
    // from its lapel: walked on along the surface, the falls beside the gorge
    // climbed the shoulder and ended level with their roll line (main's
    // corner column, three on the exact shell's finer neckline).
    const fallsDown = !shawl && h > 0 && F > 0;
    const keepTo = lapelHere ? gorgeWay.get(lapelHere) : undefined;
    if (fallsDown && !lapelHere) away = downhill(away, nP);
    else if (fallsDown && away[2] > -0.15) {
      const horiz = Math.max(1e-6, Math.hypot(away[0], away[1]));
      const k = Math.sqrt(1 - 0.15 * 0.15) / horiz;
      const d = [away[0] * k, away[1] * k, -0.15];
      const proj = sub(d, nP.map((v) => v * dot(d, nP)));
      if (len(proj) > 1e-6) away = unit(proj);
    }
    // The stand's outside: the side the fall comes down on, toward where it
    // then lies over the garment. (Taken as away from the neck's axis, it was
    // a guess along a gorge, which runs out from the neck: the stand there
    // faces round the neck, and the fall was folded down its inside, through it.)
    // Where the fall heads nearly along the stand (straight down off it, at an
    // opening's end at the centre front), that says neither side: there, the
    // side away from the neck's axis (the fall went down the stand's inside).
    let out = h > 0 ? unit(cross(t, S)) : rhat;
    const outRef = h > 0 && Math.abs(dot(out, away)) > 0.3 ? away : rhat;
    if (dot(out, outRef) < 0) out = out.map((v) => -v);
    // Toward the nearer end; how much of the corner shaping reaches here.
    const fromEnd = Math.min(arc[i], total - arc[i]), endward = arc[i] < total / 2 ? -1 : 1;
    const reach = Math.max(0, 1 - fromEnd / Lb);
    // The fall's way, as a line from the roll: down over the stand a layer
    // off it, then on over the garment a layer off it. Where the two meet
    // neither runs on past the other (the stand's part stops where it would
    // come nearer the garment than a layer; the garment's starts where it is
    // out past the stand's): else the line doubles back at the turn. Its
    // rows are evenly along the line's own length; spaced by the lengths
    // asked instead, two rows met at the turn a millimetre apart and the
    // drape stretched the cloth between them sevenfold.
    const way: { q: V3; w: number }[] = [{ q: top, w: -1 }];
    if (h > 0) for (let k = 1; k <= 6; k++) {
      const q = add(add(top, S, -k / 6), out, LAYER_OFF), under = onSurface(q);
      if (k > 1 && dot(sub(q, under.p), under.n) < 0.9 * LAYER_OFF) break;
      way.push({ q, w: -1 });
    }
    {
      let cur = onSurface(p), dir = away, walked = 0;
      const push = () => { const q = add(cur.p, cur.n, LAYER_OFF); if (h <= 0 || dot(sub(q, p), out) >= 0.9 * LAYER_OFF) way.push({ q, w: walked }); };
      push();
      for (let it = 0; it < 400 && walked < Fi + 0.01; it++) {
        const nxt = onSurface(add(cur.p, dir, 0.005));
        const moved = sub(nxt.p, cur.p), l = len(moved);
        if (l < 1e-7) break;
        dir = fallsDown ? downhill(unit(moved), nxt.n, keepTo) : unit(moved); walked += l; cur = nxt;
        push();
      }
    }
    // Where the garment ends before the fall does (the opening), on straight.
    if (way.length > 1) {
      const last = way[way.length - 1], prev = way[way.length - 2], d = unit(sub(last.q, prev.q));
      way.push({ q: add(last.q, d, Fi + 0.01), w: last.w < 0 ? -1 : last.w + Fi + 0.01 });
    }
    const along = [0];
    for (let k = 1; k < way.length; k++) along.push(along[k - 1] + len(sub(way[k].q, way[k - 1].q)));
    for (let j = 0; j < rows; j++) {
      if (j <= nS) { grid.push(nS ? add(p, S, j / nS) : p.slice()); onGarment.push(false); continue; }
      const f = Math.min(along[along.length - 1], (Fi * (j - nS)) / nF);
      let k = 1;
      while (k < along.length - 1 && along[k] < f) k++;
      const u = (f - along[k - 1]) / Math.max(1e-12, along[k] - along[k - 1]);
      const at = add(way[k - 1].q, sub(way[k].q, way[k - 1].q), u);
      if (way[k].w < 0 || way[k - 1].w < 0) { grid.push(at); onGarment.push(false); continue; }
      // On the garment: toward the ends, reaching on past them (`point`) and drawn back round the corner (`round`).
      const beyond = way[k - 1].w + (way[k].w - way[k - 1].w) * u, span = Math.max(1e-6, along[along.length - 1] - along[way.findIndex((e) => e.w >= 0)]);
      const pull = o.round > 0 && f > Fi - o.round ? o.round - Math.sqrt(Math.max(0, o.round * o.round - (f - (Fi - o.round)) ** 2)) : 0;
      const shift = reach * (o.point * Math.min(1, beyond / span) - pull);
      if (Math.abs(shift) > 1e-6) { const hit = walk(alongNeck(arc[i] + endward * shift), away, beyond); grid.push(add(hit.p, hit.n, LAYER_OFF)); } else grid.push(at);
      onGarment.push(true);
    }
  }
  const id = (i: number, j: number) => i * rows + j;
  untangleGrid(grid, n, rows, (v, q) => {
    if (v % rows === 0) return undefined;
    if (!onGarment[v]) return q;
    const on = onSurface(q);
    return add(on.p, on.n, LAYER_OFF);
  });
  const colour = collar.rgba ?? ctx.colour;
  const lapelPts = ctx.lapels.flatMap((l) => l.piece.start);
  /**
   * A piece of the collar: columns i0..i1, rows j0..j1, flattened as
   * modelled (its grain up column `grain`), started there, its rows on the
   * garment held from sinking into it. `sharedOf` names its points that are
   * points already.
   */
  type Part = AddOnPiece & { loc: (i: number, j: number) => number; kept: Set<number> };
  const piece = (name: string, i0: number, i1: number, j0: number, j1: number, grain: number, sharedOf: (i: number, j: number) => NeckRef | undefined): Part => {
    const cols = j1 - j0 + 1;
    const loc = (i: number, j: number) => (i - i0) * cols + (j - j0);
    const pts: V3[] = [];
    for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) pts.push(grid[id(i, j)]);
    // For a one-piece folded collar (stand + fall in one piece, spanning the
    // roll line j = nS), both stand and fall hang below the curved roll line in
    // 3D, doubling the roll line's geodesic curvature (210+210 = 420 deg at the
    // shoulders -> 12-15% flattening strain). Unfold the fall rows across the
    // stand direction at each column before flattening so the 2D pattern is the
    // true developable unfolded strip while `start` keeps the 3D folded pose.
    let flatPts = pts;
    if (!shawl && j0 < nS && j1 > nS) {
      flatPts = pts.map((q) => q.slice());
      for (let i = i0; i <= i1; i++) {
        const base = grid[id(i, j0)], roll = grid[id(i, nS)];
        const prevI = Math.max(i0, i - 1), nextI = Math.min(i1, i + 1);
        const tRoll = unit(sub(grid[id(nextI, nS)], grid[id(prevI, nS)]));
        // Continue along the stand's own smooth axis `unit(roll - base)` (not
        // orthogonalised against tRoll, which fans out sharply at the shoulder
        // corners), tilted slightly outward toward the fall so the outer edge
        // flares gently longer than the neckline without doubling the roll
        // line's geodesic curvature.
        const up = unit(sub(roll, base));
        const fallEnd = sub(grid[id(i, j1)], roll);
        let outDir = unit(cross(tRoll, up));
        if (dot(outDir, fallEnd) < 0) outDir = outDir.map((v) => -v);
        const uExt = unit(add(up, outDir, 0.45));
        let cum = 0;
        for (let j = nS + 1; j <= j1; j++) {
          cum += len(sub(grid[id(i, j)], grid[id(i, j - 1)]));
          flatPts[loc(i, j)] = add(roll, uExt, cum);
        }
      }
    }
    const tris: number[] = [];
    for (let i = i0; i < i1; i++) for (let j = j0; j < j1; j++) {
      const a = loc(i, j), b = loc(i + 1, j);
      tris.push(a, b, b + 1, a, b + 1, a + 1);
    }
    const flat = flattenPanel(name, flatPts, tris, Array.from({ length: tris.length / 3 }, (_, t) => t), [], 15, [0, 0, 1]);
    const uv: number[][] = new Array(pts.length);
    flat.points.forEach((g, l) => { uv[g] = flat.uv[l]; });
    const up = [uv[loc(grain, j1)][0] - uv[loc(grain, j0)][0], uv[loc(grain, j1)][1] - uv[loc(grain, j0)][1]];
    const ang = Math.PI / 2 - Math.atan2(up[1], up[0]), ca = Math.cos(ang), sa = Math.sin(ang);
    for (let l = 0; l < uv.length; l++) { const [u, v] = uv[l]; uv[l] = [ca * u - sa * v, sa * u + ca * v]; }
    const start = pts.map((q) => ctx.toWorld(q));
    // Round a closed neckline its two ends meet: they start a hair apart
    // (each drawn toward its own next column), not on top of each other,
    // where continuous collision (clothCcd) found them meeting at every look
    // and held the collar round them still. Its neck point stays shared.
    if (closed) for (const [a, b] of [[0, 1], [n - 1, n - 2]]) {
      if (a < i0 || a > i1 || b < i0 || b > i1) continue;
      for (let j = Math.max(j0, 1); j <= j1; j++) {
        const d = sub(start[loc(b, j)], start[loc(a, j)]), l = len(d);
        if (l > 1e-9) start[loc(a, j)] = add(start[loc(a, j)], d, END_GAP / 2 / l);
      }
    }
    const shared: AddOnPiece['shared'] = [];
    for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) { const r = sharedOf(i, j); if (r) shared.push({ local: loc(i, j), ...r }); }
    const isShared = new Set(shared.map((q) => q.local));
    const tacks: AddOnTack[] = [], kept = new Set<number>();
    for (let i = i0; i <= i1; i++) for (let j = j0 + 1; j <= j1; j++) {
      const l = loc(i, j);
      if (isShared.has(l)) continue;
      const w = start[l];
      // Over a lapel, a layer further off.
      const overLapel = lapelPts.some((q) => len(sub(q, w)) < 1.5 * ctx.spacing);
      const off = overLapel ? 2 * LAYER_OFF : LAYER_OFF;
      if (!onGarment[id(i, j)]) {
        // The fall's rows between the stand and the garment lie on the
        // chord from the stand's last point to the garment's first, which
        // cuts the corner between them: each end a layer off, the middle
        // can come nearer. Where one lies over the garment (its nearest
        // point there square under it), it is kept as far off as the rows
        // on the garment beside it, lifted and not tacked: a notched
        // jacket's came 0.2 mm off its front, through the collar's own rows,
        // once its front darts ended at points of the mesh. One hanging on
        // past the garment's edge (an opening's end) stays: pulled onto the
        // edge, the end's rows met there.
        if (j > nS) {
          const { tack, at } = nearestTack(w, ctx.tris, ctx.x, ctx.worldNormal, off, true, l);
          const foot = [0, 1, 2].map((k) => tack.bary[0] * ctx.x[tack.tri[0]][k] + tack.bary[1] * ctx.x[tack.tri[1]][k] + tack.bary[2] * ctx.x[tack.tri[2]][k]);
          const nrm = unit(sub(at, foot)), d = sub(w, foot), h = dot(d, nrm);
          if (h < off && len(sub(d, nrm.map((v) => v * h))) < 0.1 * off) { start[l] = at; kept.add(l); }
        }
        continue;
      }
      const { tack, at } = nearestTack(w, ctx.tris, ctx.x, ctx.worldNormal, off, true, l);
      if (overLapel || !shawl) { start[l] = at; kept.add(l); }
      tacks.push(tack);
    }
    const m = i1 - i0 + 1;
    const outline = [
      ...Array.from({ length: m }, (_, k) => loc(i0 + k, j0)),
      ...Array.from({ length: cols - 1 }, (_, k) => loc(i1, j0 + k + 1)),
      ...Array.from({ length: m - 1 }, (_, k) => loc(i1 - 1 - k, j1)),
      ...Array.from({ length: cols - 2 }, (_, k) => loc(i0, j1 - 1 - k)),
    ];
    return { name, rgba: colour, ...(collar.rgba ? {} : { tint: 1 }), ...(collar.material ? { material: collar.material } : {}), ...(collar.materialOverrides ? { materialOverrides: collar.materialOverrides } : {}), uv, tris, outline, start, tacks, shared, pressed: true, strain95: flat.strain95, loc, kept };
  };
  /**
   * The pieces as started, put right where setting them down on the garment
   * as worn (not the surface they were modelled on), a layer off it, set
   * them through themselves or each other again: the collar's grid is
   * smoothed where it crosses, as above, each point on the garment set down
   * on it again and tacked where it now lies. The neck row stays.
   */
  const settle = (parts: { pc: Part; i0: number; i1: number; j0: number; j1: number }[]) => {
    ctx.letDown?.(parts.map((pt) => pt.pc));
    const gx = ctx.startX ?? ctx.x;
    const W: V3[] = new Array(n * rows), owners: { pc: Part; l: number }[][] = Array.from({ length: n * rows }, () => []);
    for (const { pc, i0, i1, j0, j1 } of parts) {
      const sharedHere = new Set((pc.shared ?? []).map((q) => q.local));
      for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) {
        const v = id(i, j), l = pc.loc(i, j);
        owners[v].push({ pc, l });
        if (!W[v] || !sharedHere.has(l)) W[v] = pc.start[l];
      }
    }
    const tackOf = (pc: Part, l: number) => pc.tacks.find((t) => t.local === l);
    const was = W.map((q) => q.slice());
    untangleGrid(W, n, rows, (v, q) => {
      if (v % rows === 0) return undefined;
      const own = owners[v].find(({ pc, l }) => pc.kept.has(l));
      const tk = own && tackOf(own.pc, own.l);
      return own ? nearestTack(q, ctx.tris, gx, ctx.worldNormal, tk?.offset ?? LAYER_OFF, true, own.l).at : q;
    });
    for (let v = 0; v < W.length; v++) {
      if (len(sub(W[v], was[v])) < 1e-12) continue;
      for (const { pc, l } of owners[v]) {
        pc.start[l] = W[v];
        const k = pc.tacks.findIndex((t) => t.local === l);
        if (k >= 0) pc.tacks[k] = nearestTack(W[v], ctx.tris, gx, ctx.worldNormal, pc.tacks[k].offset, true, l).tack;
      }
    }
  };
  const onNeck = (i: number, j: number) => (j === 0 ? neckPts[i].ref : undefined);
  if (shawl) {
    // Halves either side of the centre back, the right one's centre-back
    // column the left one's points (the seam); each cut in one with the
    // front its gorge is on, laid in that front's pattern where its gorge
    // and neckline points already are.
    let mid = 0;
    for (let i = 0; i < n; i++) if (Math.abs(arc[i] - cbArc) < Math.abs(arc[mid] - cbArc)) mid = i;
    const halves: Part[] = [];
    for (const [i0, i1, endCol] of [[0, mid, 0], [mid, n - 1, n - 1]] as const) {
      const lapel = neckPts[endCol].lapel;
      const left = halves[0] as Part | undefined;
      const half = piece(`shawl${suffix}${lapel ? lapel.piece.name.slice(-1) : halves.length ? 'R' : 'L'}`, i0, i1, 0, rows - 1, mid, (i, j) => onNeck(i, j) ?? (left && i === mid ? { piece: left.name, at: left.loc(mid, j) } : undefined));
      if (lapel?.piece.joinPanel) {
        const front = ctx.panelPoints(lapel.piece.joinPanel);
        const inFront = (i: number) => !!neckPts[i].lapel || (neckPts[i].shell !== undefined && front.has(neckPts[i].shell!));
        // Round its own edges from the lapel's point to where its neck edge comes onto the front at the shoulder.
        const dir = endCol === 0 ? 1 : -1;
        let junction = mid;
        while (junction !== endCol && !inFront(junction)) junction -= dir;
        const path = [
          ...Array.from({ length: rows }, (_, j) => half.loc(endCol, j)),
          ...Array.from({ length: Math.abs(mid - endCol) }, (_, k) => half.loc(endCol + dir * (k + 1), rows - 1)),
          ...Array.from({ length: rows - 1 }, (_, j) => half.loc(mid, rows - 2 - j)),
          ...Array.from({ length: Math.abs(mid - junction) }, (_, k) => half.loc(mid - dir * (k + 1), 0)),
        ];
        // Laid in the front's pattern by its gorge: fitted onto the lapel's top edge as the lapel lies there.
        // Laid in the front's pattern where its neck edge's points already are
        // (the gorge, and the neckline up to the shoulder). Mirrored first if
        // its triangles are wound in toward the neck: the front's are wound
        // out, and both lie counter-clockwise flat.
        const onFront = Array.from({ length: n }, (_, i) => i).filter((i) => (dir > 0 ? i <= junction : i >= junction) && inFront(i));
        const frontUv = (i: number): number[] | undefined => {
          const q = neckPts[i];
          if (q.lapel) return q.lapel.piece.uv[q.ref.at!];
          const pn = ctx.panelUv(lapel.piece.joinPanel!, q.shell!);
          return pn;
        };
        const pairs = onFront.map((i) => [half.uv[half.loc(i, 0)], frontUv(i)] as const).filter((pr): pr is readonly [number[], number[]] => !!pr[1]);
        if (pairs.length > 0 && i1 > i0) {
          const c = Math.min(i1 - 1, Math.floor((i0 + i1) / 2));
          const ta = half.start[half.loc(c, 0)], tb = half.start[half.loc(c + 1, 0)], tc = half.start[half.loc(c + 1, 1)];
          const wound = cross(sub(tb, ta), sub(tc, ta)), radial = ctx.fromWorld(ta);
          const inward = dot(wound, [radial[0], radial[1] - neck.centreY(radial[2]), 0]) < 0;
          const place = fit2(pairs.map((pr) => pr[0]), pairs.map((pr) => pr[1]), inward);
          half.uv = half.uv.map(place);
          half.joinPanel = lapel.piece.joinPanel;
          half.joinPath = path;
        }
      }
      halves.push(half);
    }
    settle([{ pc: halves[0], i0: 0, i1: mid, j0: 0, j1: rows - 1 }, { pc: halves[1], i0: mid, i1: n - 1, j0: 0, j1: rows - 1 }]);
    return halves;
  }
  const grainCol = Math.floor(n / 2);
  if (o.separateStand && nS > 0 && nF > 0) {
    const band = piece(`collarStand${suffix}`, 0, n - 1, 0, nS, grainCol, onNeck);
    const fall = piece(`collar${suffix}`, 0, n - 1, nS, rows - 1, grainCol, (i, j) => (j === nS ? { piece: band.name, at: band.loc(i, nS) } : undefined));
    settle([{ pc: band, i0: 0, i1: n - 1, j0: 0, j1: nS }, { pc: fall, i0: 0, i1: n - 1, j0: nS, j1: rows - 1 }]);
    return [band, fall];
  }
  const one = piece(`collar${suffix}`, 0, n - 1, 0, rows - 1, grainCol, onNeck);
  settle([{ pc: one, i0: 0, i1: n - 1, j0: 0, j1: rows - 1 }]);
  return [one];
}

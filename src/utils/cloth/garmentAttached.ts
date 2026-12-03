/**
 * Cloth of any shape sewn onto a garment along one of its lines
 * (GarmentDraft.attached): a flat outline, meshed, the stretch of it that is
 * sewn laid along the line (by fraction of its length, so a longer edge is
 * gathered onto a shorter line) and tacked there; the rest started hanging
 * from the line, down the garment where it lies over it and on down past
 * it, and left free to fall as the cloth does.
 */

import { BOARD_STIFFNESS } from './clothBoards';
import type { AttachLip, BodyFormMeasurements, ClothMaterial, FabricName, GarmentAttachment, GarmentTrim } from '../../types/cloth';
import { resolveWornPoints } from './garmentPoint';
import { wornInterpolator } from './wornShape';
import { clothBendRigidity, fabricMaterial, meshOutline, resampleHole, resolveClothMaterial } from './clothMesh';
import { heightsOver, nearestTack, SEWN_OFF, type AddOnPiece, type AddOnTack } from './garmentAddOns';
import { fitPoint, fitPointBack, limbThrough, relaxFitted, straightThrough, untangle, type FitLimbs, type FitRelaxPiece } from './attachedFit';

type V3 = number[];
const sub = (a: V3, b: V3) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const unit = (a: V3) => { const l = Math.hypot(a[0], a[1], a[2]); return l > 1e-12 ? [a[0] / l, a[1] / l, a[2] / l] : null; };

/** Passes relaxing a start toward its cut lengths. */
const RELAX_PASSES = 40;

/** Clear of the garment where it starts lying over it, past the sewn edge. */
const LIE_OFF = 0.006;
/** How far off the face of a garment's edge a piece sewn to that edge starts, metres: off it, not in it. */
const EDGE_OFF = 0.0006;
const DOWN = [0, 0, -1];
/** Across a line running down, how far off level (the sine, on average along it) it still counts as level: no side of it is down. About a degree. */
const LEVEL_ACROSS = 0.02;
/** The finest a piece sewn on is meshed, metres. */
const MIN_STEP = 0.008;
/** The most a piece is lifted, point by point, to lie over what it hangs on; more, and it is moved clear and sewn on. */
const LIFT_MAX = 0.06;
/**
 * Whether a piece may start laid on the garment, lifted point by point: off,
 * as measured on a hem ruffle and a cape (3 and 28 crossings moved clear and
 * sewn on; 50 and 150 laid on).
 */
const LAY_ON = false;
/** How far from its seam (flat, metres) a piece placed as worn follows its seam onto its line. */
const SEAM_FOLLOW = 0.06;
/** How far off the garment a point of a piece that lies on it (`lies`) may be and still be held there, metres. */
const LIES_WITHIN = 0.012;
/** How far off the body a piece worn over a part of it (`fit`) is kept as it starts, metres. */
const FIT_CLEAR = 0.008;
/** Within this of its sewn side (flat, metres), a fitted piece's points may lie on the garment they are sewn to. */
const FIT_SEAM_NEAR = 0.03;
/** A hung piece started stretched more than this past its cut lengths (95th percentile of its edges) is drawn to them before it starts. */
const HUNG_STRAIN = 0.05;
/** Minimum clearance added per stacked sewn-on layer beyond the two sheets' thicknesses, metres (matches garmentLining.liningStart). */
const STACK_CLEAR = 0.002;
/**
 * How much further off its line a piece's seam lies past a prior piece sewn
 * along the same stretch, metres: both sheets' thicknesses plus clearance so
 * stacked seams start clear of self-contact and mesh sagitta (for equal
 * thicknesses `t`, `2 * t + 0.002`, matching `garmentLining.liningStart`).
 */
export const stackLayerOffset = (priorThickness: number, selfThickness = priorThickness): number =>
  priorThickness + selfThickness + STACK_CLEAR;
/** A piece sewn on before counts as on the same stretch where it starts this near the line laterally, metres. */
const STACK_NEAR = 0.006;
/** The share of its points that may start not quite clear, for it to start laid on all the same. */
const STRAY = 0.03;

/** The outline's points from `i` round to `j`, both included. */
function chain(outline: [number, number][], i: number, j: number): [number, number][] {
  const n = outline.length, out: [number, number][] = [];
  for (let k = i; ; k = (k + 1) % n) { out.push(outline[k]); if (k === j) break; }
  return out;
}

/**
 * The angle round a closed line from straight ahead (its front middle),
 * toward the wearer's left, about its middle: the middle by length along it,
 * not by its points, which bunch where its mesh is finer (by its points, a
 * cap's band read its front 2 mm to one side, and its peak sat off centre).
 */
function turnRound(run: number[], x: number[][]): (i: number) => number {
  const c = [0, 0, 0];
  let total = 0;
  for (let k = 0; k < run.length; k++) {
    const a = x[run[k]], b = x[run[(k + 1) % run.length]], l = Math.hypot(...sub(b, a) as [number, number, number]);
    for (let q = 0; q < 3; q++) c[q] += ((a[q] + b[q]) / 2) * l;
    total += l;
  }
  for (let q = 0; q < 3; q++) c[q] /= total || 1;
  return (i: number) => Math.atan2(x[i][0] - c[0], -(x[i][1] - c[1]));
}

/**
 * A line's points in the order its fractions run: round a closed one from
 * its front middle toward the wearer's left (+x), as an edge profile runs;
 * along an open one toward the wearer's left, or down if it runs more down
 * than across. In the world frame the garment stands in: +x its left, -y its front.
 */
export function orientRun(run: number[], closed: boolean, x: number[][]): number[] {
  if (closed) {
    const turn = turnRound(run, x);
    let k0 = 0;
    for (let k = 1; k < run.length; k++) if (Math.abs(turn(run[k])) < Math.abs(turn(run[k0]))) k0 = k;
    const r = [...run.slice(k0), ...run.slice(0, k0)];
    // Toward +x first: the turn grows from the start.
    const ahead = r.findIndex((i, k) => k > 0 && Math.abs(turn(i)) > 0.2);
    return ahead > 0 && turn(r[ahead]) < 0 ? [r[0], ...r.slice(1).reverse()] : r;
  }
  const a = x[run[0]], b = x[run[run.length - 1]];
  const across = b[0] - a[0], down = a[2] - b[2];
  const forward = Math.abs(across) >= Math.abs(down) ? across > 0 : down > 0;
  return forward ? run : [...run].reverse();
}

/** A line of the garment by its points: where it is, which way it runs and faces, at a fraction of its length. */
function lineAlong(run: number[], closed: boolean, x: number[][], normalOf: (p: number) => number[]) {
  const ids = closed ? [...run, run[0]] : run;
  const cum = [0];
  for (let k = 1; k < ids.length; k++) cum.push(cum[k - 1] + Math.hypot(...sub(x[ids[k]], x[ids[k - 1]])));
  const length = cum[cum.length - 1];
  // Round a closed line, 0 exactly straight ahead, between its points: at the
  // point nearest it, a stretch sewn on was up to half a point's spacing to
  // one side (a cap's peak, one end reaching 4 mm further than the other).
  let s0 = 0;
  if (closed && run.length > 2) {
    const turn = turnRound(run, x), t0 = turn(run[0]);
    if (t0 < 0) { const t1 = turn(run[1]); if (t1 > t0) s0 = Math.min(1, -t0 / (t1 - t0)) * cum[1]; }
    else if (t0 > 0) { const tl = turn(run[run.length - 1]); if (tl < t0) s0 = -Math.min(1, t0 / (t0 - tl)) * (length - cum[cum.length - 2]); }
  }
  const at = (f: number) => {
    const s = closed ? ((((f * length + s0) % length) + length) % length) : Math.max(0, Math.min(1, f)) * length;
    let k = 1;
    while (k < cum.length - 1 && cum[k] < s) k++;
    const a = ids[k - 1], b = ids[k], u = cum[k] > cum[k - 1] ? (s - cum[k - 1]) / (cum[k] - cum[k - 1]) : 0;
    const p = x[a].map((v, q) => v + (x[b][q] - v) * u);
    const t = unit(sub(x[b], x[a])) ?? [1, 0, 0];
    const na = normalOf(a), nb = normalOf(b);
    const n = unit(na.map((v, q) => v + (nb[q] - v) * u)) ?? na;
    return { p, t, n, particle: u < 0.5 ? a : b };
  };
  /** Its own points, at the fraction of it each is at. */
  const verts = ids.slice(0, closed ? -1 : undefined).map((id, k) => ({ f: closed ? ((((cum[k] - s0) / length) % 1) + 1) % 1 : cum[k] / length, p: x[id], n: normalOf(id) }));
  return { length, at, verts };
}

/** Which way each named lip lies from its line, in the garment's frame (+x the wearer's left, -y the front). */
const LIP_WAY: Record<Exclude<AttachLip, 'both'>, V3> = { left: [1, 0, 0], right: [-1, 0, 0], above: [0, 0, 1], below: [0, 0, -1], front: [0, -1, 0], back: [0, 1, 0] };

/**
 * The lips of the garment's openings, for a piece sewn along one
 * (GarmentAttachment.lip). `lipsAt` gives each lip's particle at a point of
 * an open line (one per side; one alone elsewhere), and `hostTris` holds
 * each lip's own triangles. Sewn to the garment's points alone, a piece on
 * an opening took whichever lip the point was first given, its tacks on
 * triangles of either (a slit's flap, 13 tacks: 4 on the upper lip, 9 on the
 * lower, 9 of them on no triangle of the cloth).
 */
function openingLips(x: number[][], hostTris: number[], normalOf: (p: number) => number[], lipsAt: ((p: number) => number[]) | undefined, toWorld: (p: number[]) => number[]) {
  let trisAt: Map<number, number[]> | null = null;
  /** Which way a lip's cloth lies off the line at `g`, along the surface. */
  const wayOf = (p: number, g: number) => {
    if (!trisAt) { trisAt = new Map(); for (let t = 0; t < hostTris.length; t += 3) for (let c = 0; c < 3; c++) (trisAt.get(hostTris[t + c]) ?? trisAt.set(hostTris[t + c], []).get(hostTris[t + c])!).push(t); }
    const w = [0, 0, 0];
    for (const t of trisAt.get(p) ?? []) for (let c = 0; c < 3; c++) w[c] += (x[hostTris[t]][c] + x[hostTris[t + 1]][c] + x[hostTris[t + 2]][c]) / 3 - x[g][c];
    const n = normalOf(g), h = dot(w, n);
    return unit(w.map((v, c) => v - n[c] * h)) ?? [0, 0, 0];
  };
  const o = toWorld([0, 0, 0]);
  const named = (lip: Exclude<AttachLip, 'both'>) => unit(sub(toWorld(LIP_WAY[lip]), o)) ?? LIP_WAY[lip];
  /**
   * The lip a piece is sewn to at each open point of `run`, and the others
   * there: the named one (`lip`), else (and for `both`, the one it is
   * tacked to) the one on the side away from where its cloth lies (`laid`,
   * its points as laid out from the line; `seam` its sewn points), so it
   * laps over the opening. `tris` the garment's triangles less the other
   * lips' along the line, to tack it on.
   */
  return (run: number[], lip: AttachLip | undefined, laid: number[][], seam: Set<number>) => {
    const pick = new Map<number, number>(), rest = new Map<number, number[]>();
    if (!lipsAt) return { pick, rest, tris: hostTris };
    for (const g of new Set(run)) {
      const all = lipsAt(g);
      if (all.length < 2) continue;
      let want: V3;
      if (lip && lip !== 'both') want = named(lip);
      else {
        // Away from its cloth near here: its points within reach of the line's point, off its seam.
        const w = [0, 0, 0];
        for (let reach = 0.05; reach < 1 && dot(w, w) < 1e-18; reach *= 4) laid.forEach((q, j) => { if (!seam.has(j) && Math.hypot(...sub(q, x[g])) < reach) for (let c = 0; c < 3; c++) w[c] -= q[c] - x[g][c]; });
        const n = normalOf(g), h = dot(w, n);
        want = w.map((v, c) => v - n[c] * h);
      }
      let best = all[0], bd = -Infinity;
      for (const p of all) { const d = dot(wayOf(p, g), want); if (d > bd) { bd = d; best = p; } }
      pick.set(g, best);
      rest.set(g, all.filter((p) => p !== best));
    }
    const picked = new Set(pick.values());
    const other = new Set([...rest.values()].flat());
    const tris: number[] = [], extra: number[] = [];
    if (other.size) {
      for (let t = 0; t < hostTris.length; t += 3) {
        const a = hostTris[t], b = hostTris[t + 1], c = hostTris[t + 2];
        if (other.has(a) || other.has(b) || other.has(c)) continue;
        // Prefer triangles touching the chosen lip so ties at an opening's unsplit tip stay on that lip.
        if (picked.has(a) || picked.has(b) || picked.has(c)) tris.push(a, b, c);
        else extra.push(a, b, c);
      }
      tris.push(...extra);
    }
    return { pick, rest, tris: other.size ? tris : hostTris };
  };
}

/** For a piece sewn to both lips of an opening (`both`): each other lip's point at the line stitched to the seam point nearest it. */
function otherLipStitches(rest: Map<number, number[]>, seamPts: Iterable<number>, start: number[][], x: number[][], within: number): { local: number; particle: number; sew: boolean }[] {
  const seam = [...seamPts], out: { local: number; particle: number; sew: boolean }[] = [];
  if (!seam.length) return out;
  for (const [g, ps] of rest) {
    let best = seam[0], bd = Infinity;
    for (const i of seam) { const d = Math.hypot(...sub(start[i], x[g])); if (d < bd) { bd = d; best = i; } }
    // Only along the stretch it is sewn on: a point of the line past its ends is not under it.
    if (bd > within) continue;
    for (const p of ps) out.push({ local: best, particle: p, sew: false });
  }
  return out;
}

/**
 * Where a flat point is from the sewn side: the fraction along it of its
 * nearest point, and its offset from there, along the side (past an end)
 * and away from it (toward the piece's inside, positive).
 */
function fromEdge(q: number[], edge: [number, number][], inward: number): { f: number; along: number; away: number } {
  const cum = [0];
  for (let k = 1; k < edge.length; k++) cum.push(cum[k - 1] + Math.hypot(edge[k][0] - edge[k - 1][0], edge[k][1] - edge[k - 1][1]));
  const L = cum[cum.length - 1] || 1;
  let best = { f: 0, along: 0, away: 0, d: Infinity };
  for (let k = 1; k < edge.length; k++) {
    const a = edge[k - 1], b = edge[k], ab = [b[0] - a[0], b[1] - a[1]], l = Math.hypot(ab[0], ab[1]);
    if (l < 1e-12) continue;
    const t = [ab[0] / l, ab[1] / l], nv = [-t[1] * inward, t[0] * inward];
    const raw = (q[0] - a[0]) * t[0] + (q[1] - a[1]) * t[1], u = Math.max(0, Math.min(l, raw));
    const rel = [q[0] - a[0] - t[0] * u, q[1] - a[1] - t[1] * u], d = Math.hypot(rel[0], rel[1]);
    if (d < best.d) best = { f: (cum[k - 1] + u) / L, along: rel[0] * t[0] + rel[1] * t[1], away: rel[0] * nv[0] + rel[1] * nv[1], d };
  }
  return best;
}

/** The garment's surface, for the nearest point of it to a point, quickly: its triangles bucketed. */
function hostSurface(x: number[][], tris: number[], normalOf: (p: number) => number[]) {
  // Numbered cells, and only those the surface spans looked in: a point far
  // off (deep inside, out past a flare) searched every empty cell out to its
  // reach by string key, most of the time a long ruffle took to place.
  const cell = 0.03, key = (i: number, j: number, k: number) => ((i + 1024) * 2048 + (j + 1024)) * 2048 + (k + 1024);
  const buckets = new Map<number, number[]>();
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let t = 0; t < tris.length; t += 3) {
    const c = [0, 1, 2].map((q) => Math.floor((x[tris[t]][q] + x[tris[t + 1]][q] + x[tris[t + 2]][q]) / 3 / cell));
    for (let q = 0; q < 3; q++) { lo[q] = Math.min(lo[q], c[q]); hi[q] = Math.max(hi[q], c[q]); }
    const kk = key(c[0], c[1], c[2]);
    (buckets.get(kk) ?? buckets.set(kk, []).get(kk)!).push(t);
  }
  /** The nearest point within `reach` (or null), the way the surface faces there, and how far off it sideways `q` is. */
  return (q: number[], reach = 0.06): { p: number[]; n: number[]; h: number; side: number } | null => {
    const R = Math.ceil(reach / cell), ci = q.map((v) => Math.floor(v / cell));
    let best: { p: number[]; t: number; w: number[]; d: number } | null = null;
    // Shell by shell outward, done once nothing nearer can be further out.
    for (let r = 0; r <= R; r++) {
      if (best && best.d < (r - 1) * cell) break;
      const k0 = Math.max(-r, lo[2] - ci[2]), k1 = Math.min(r, hi[2] - ci[2]);
      for (let i = Math.max(-r, lo[0] - ci[0]); i <= Math.min(r, hi[0] - ci[0]); i++) for (let j = Math.max(-r, lo[1] - ci[1]); j <= Math.min(r, hi[1] - ci[1]); j++) {
      // The shell's cells only: its two caps in k, unless this column is on its side.
      const side = Math.abs(i) === r || Math.abs(j) === r;
      for (let k = side ? k0 : -r; k <= (side ? k1 : r); k += side || r === 0 ? 1 : 2 * r) {
      if (k < k0 || k > k1) continue;
      for (const t of buckets.get(key(ci[0] + i, ci[1] + j, ci[2] + k)) ?? []) {
        const a = x[tris[t]], b = x[tris[t + 1]], c = x[tris[t + 2]];
        const ab = sub(b, a), ac = sub(c, a), ap = sub(q, a);
        const d1 = dot(ab, ap), d2 = dot(ac, ap), d3 = dot(ab, ab), d4 = dot(ab, ac), d5 = dot(ac, ac), den = d3 * d5 - d4 * d4;
        let v = den > 1e-14 ? (d5 * d1 - d4 * d2) / den : 0, w = den > 1e-14 ? (d3 * d2 - d4 * d1) / den : 0;
        v = Math.max(0, Math.min(1, v)); w = Math.max(0, Math.min(1 - v, w));
        const p = [a[0] + ab[0] * v + ac[0] * w, a[1] + ab[1] * v + ac[1] * w, a[2] + ab[2] * v + ac[2] * w];
        const d = Math.hypot(...sub(p, q));
        if (!best || d < best.d) best = { p, t, w: [1 - v - w, v, w], d };
      }
      }
      }
    }
    if (!best || best.d > reach) return null;
    const ids = [tris[best.t], tris[best.t + 1], tris[best.t + 2]];
    const n = unit([0, 1, 2].map((k) => ids.reduce((acc, id, m) => acc + best!.w[m] * normalOf(id)[k], 0))) ?? [0, 0, 1];
    const rel = sub(q, best.p), h = dot(rel, n);
    return { p: best.p, n, h, side: Math.hypot(...rel.map((v, k) => v - n[k] * h)) };
  };
}

/**
 * The attached pieces, on the garment's lines as they start: `runsOf` the
 * runs of particles a line name picks (both of a pair), `x` the particles,
 * `hostTris` and `normalOf` the garment's surface, `below` what is sewn on
 * already (stacked over, not through), `clearOf` other surfaces to start
 * clear of (the body the garment is on), `turns` how far a piece (by name)
 * is turned about its line as it is arranged (ClothTurn), degrees.
 */
export function attachedPieces(list: GarmentAttachment[], runsOf: (along: string) => { run: number[]; closed: boolean }[], x: number[][], hostTris: number[], normalOf: (p: number) => number[], spacing: number, colour: number[], below: AddOnPiece[] = [], clearOf: { x: number[][]; tris: number[]; normalOf: (p: number) => number[] }[] = [], turns: Map<string, number> = new Map(), hostMaterial: FabricName = 'jersey', warnings?: string[], toWorld: (p: number[]) => number[] = (p) => p, fabrics?: Record<string, ClothMaterial>, limbs?: FitLimbs, lipsAt?: (p: number) => number[], form?: BodyFormMeasurements): AddOnPiece[] {
  const out: AddOnPiece[] = [];
  const lips = openingLips(x, hostTris, normalOf, lipsAt, toWorld);
  // Pieces started worn over a body part (`fit`), drawn to their cut lengths together once all are placed.
  const fitted: { name: string; relax: FitRelaxPiece; hung?: boolean; fallback?: { start: number[][]; stitches: { local: number; particle: number; sew: boolean }[] }; retryBack?: () => void }[] = [];
  const hostMesh = { x, tris: hostTris, normalOf };
  // Each piece's stretches by point, for joins between pieces, made once both are.
  const built = new Map<string, { stretch: (i: number, j: number) => number[]; n: number }>();
  let freeEdges: Map<string, number> | null = null;
  const later: { from: string; jn: NonNullable<GarmentAttachment['joins']>[number] }[] = [];
  for (let idx = 0; idx < list.length; idx++) {
    const a = list[idx];
    if (a.outline.length < 3) {
      warnings?.push(`attached[${idx}] '${a.name}': outline has fewer than 3 points and was not placed.`);
      continue;
    }
    const n = a.outline.length;
    const [i0, i1] = (a.sewn ?? [0, 1]).map((i) => ((Math.round(i) % n) + n) % n);
    // Placed as worn, it may be sewn by its `tacked` stretches alone, or only lie on the garment (`sewn` from a point to itself).
    const worn = !!a.worn?.length;
    if (i0 === i1 && !worn) {
      warnings?.push(`attached[${idx}] '${a.name}': sewn edge indices [${i0}, ${i1}] are equal and was not placed.`);
      continue;
    }
    const sewnEdge = chain(a.outline, i0, i1);
    let sewnLen = 0;
    for (let k = 1; k < sewnEdge.length; k++) sewnLen += Math.hypot(sewnEdge[k][0] - sewnEdge[k - 1][0], sewnEdge[k][1] - sewnEdge[k - 1][1]);
    if (sewnLen < 1e-6 && !worn) {
      warnings?.push(`attached[${idx}] '${a.name}': sewn edge has zero length and was not placed.`);
      continue;
    }
    const runs = a.along === undefined ? [] : runsOf(a.along).filter((r) => r.run.length >= 2);
    if (runs.length === 0 && !a.worn?.length) {
      warnings?.push(`attached[${idx}] '${a.name}': matched zero seam/edge runs along '${a.along}' and was not placed.`);
      continue;
    }
    const copies = Math.max(1, Math.round(a.repeat ?? 1));
    const [s0, sTo] = a.span ?? [0, 1];
    // Fine enough that its sewn side has a few points, and no coarser than the cloth.
    // Meshed side by side of its outline, so any stretch of it (sewn on, joined) is known by its points.
    // Fine enough for its sewn side and its narrowest part to bend (a band
    // one triangle deep could not fold over the line it hangs from), and no
    // coarser than the cloth.
    let shortest = Infinity;
    for (let k = 0; k < n; k++) { const l = Math.hypot(a.outline[(k + 1) % n][0] - a.outline[k][0], a.outline[(k + 1) % n][1] - a.outline[k][1]); if (l > 1e-6) shortest = Math.min(shortest, l); }
    // Placed as worn, at about its outline's own spacing: a piece detached
    // keeps the density it was made at (its shortest side halved, a belt's
    // outline drawn at its mesh's step came out meshed three times as fine).
    // Its samples are its points as it was (up to their cap): the step a
    // triangular mesh of that many over its area has.
    let area2 = 0;
    for (let k = 0; k < n; k++) area2 += a.outline[k][0] * a.outline[(k + 1) % n][1] - a.outline[(k + 1) % n][0] * a.outline[k][1];
    const wasStep = worn ? Math.sqrt(Math.abs(area2) / (Math.sqrt(3) * Math.max(3, a.worn!.length))) : spacing;
    const step = worn ? Math.max(MIN_STEP / 2, Math.min(spacing, wasStep)) : Math.max(MIN_STEP, Math.min(spacing, sewnLen / 4, shortest / 2));
    // Its sewn side at least twice as fine as the line it goes along: at the
    // cloth's step, its chords cut under a curving line's points (a neckline
    // rising over the shoulder) and the garment's edge ran through it.
    const counts: Record<string, number> = {};
    if (!worn && runs.length && sewnLen > 1e-6) {
      let lineStep = Infinity;
      for (const { run, closed } of runs) {
        let L = 0;
        for (let k = 1; k < run.length + (closed ? 1 : 0); k++) L += Math.hypot(...sub(x[run[k % run.length]], x[run[k - 1]]) as [number, number, number]);
        lineStep = Math.min(lineStep, L / Math.max(1, run.length - (closed ? 0 : 1)));
        const share = ((closed && sTo < s0 ? sTo + 1 : sTo) - s0) * L / copies, laid = Math.min(share, sewnLen);
        const want = Math.ceil((2 * laid) / Math.max(1e-6, lineStep));
        for (let k = i0; k !== i1; k = (k + 1) % n) {
          const q0 = a.outline[k], q1 = a.outline[(k + 1) % n], lk = Math.hypot(q1[0] - q0[0], q1[1] - q0[1]);
          // No finer than half its step: finer, a curved side's slivers left its mesh short of its outline.
          counts[`s${k}`] = Math.max(counts[`s${k}`] ?? 0, Math.round(lk / step), Math.min(Math.ceil((2 * lk) / step), Math.ceil((want * lk) / sewnLen)));
        }
      }
    }
    const holeLoops = (a.holes ?? []).map((h) => resampleHole(h.pts, step));
    const mesh = keptMesh(a) ?? meshOutline(a.outline.map((q, k) => ({ id: `s${k}`, pts: [q, a.outline[(k + 1) % n]] })), step, counts, holeLoops);
    const meshHoles: number[][] | undefined = 'holeVerts' in mesh && Array.isArray(mesh.holeVerts) && mesh.holeVerts.length ? (mesh.holeVerts as number[][]) : undefined;
    if (mesh.tris.length === 0) {
      warnings?.push(`attached[${idx}] '${a.name}': outline produced zero triangles and was not placed.`);
      continue;
    }
    const stretch = (i: number, j: number) => { const out: number[] = []; for (let k = i; k !== j; k = (k + 1) % n) out.push(...(out.length ? mesh.edgeVerts[`s${k}`].slice(1) : mesh.edgeVerts[`s${k}`])); return out; };
    const onSewn = new Set(stretch(i0, i1));
    const pm = resolveClothMaterial(fabricMaterial(a.material ?? hostMaterial, fabrics), a.materialOverrides);
    const board = clothBendRigidity(pm) >= BOARD_STIFFNESS;
    // Its own stretches sewn together (a hood's crown, anything folded and sewn): paired by fraction along each.
    const selfStitches: [number, number][] = [];
    built.set(a.name, { stretch, n });
    for (const jn of a.joins ?? []) {
      if (jn.with) { later.push({ from: a.name, jn }); continue; }
      const ix = (v: number) => ((Math.round(v) % n) + n) % n;
      const B0 = stretch(ix(jn.b[0]), ix(jn.b[1]));
      for (const [v, w] of pairByFraction(stretch(ix(jn.a[0]), ix(jn.a[1])), jn.reversed ? [...B0].reverse() : B0)) if (v !== w) selfStitches.push([v, w]);
    }
    // Elastic or a drawstring along stretches of its own outline.
    const elasticRuns = (a.elastics ?? []).map((el) => {
      const ix = (v: number) => ((Math.round(v) % n) + n) % n, i = ix(el.edge[0]), j = ix(el.edge[1]);
      return { locals: [...stretch(i, j), mesh.edgeVerts[`s${(j - 1 + n) % n}`].at(-1)!].filter((v, k, arr) => arr.indexOf(v) === k), ...(el.ratio !== undefined ? { ratio: el.ratio } : {}), ...(el.stiffness !== undefined ? { stiffness: el.stiffness } : {}) };
    }).filter((r) => r.locals.length >= 2);
    // Which side of the sewn side the piece is on: the side a step off it,
    // along it, falls inside the outline (by most of its length). Toward the
    // outline's middle instead, a deep crescent (a peak curved to a head) was
    // laid out on the wrong side, into the head.
    let votes = 0;
    for (let k = 1; k < sewnEdge.length; k++) {
      const p0 = sewnEdge[k - 1], p1 = sewnEdge[k], dx = p1[0] - p0[0], dy = p1[1] - p0[1], l = Math.hypot(dx, dy);
      if (l < 1e-9) continue;
      const m = [(p0[0] + p1[0]) / 2, (p0[1] + p1[1]) / 2], step = Math.min(1e-3, l / 4);
      if (insideOutline([m[0] - (dy / l) * step, m[1] + (dx / l) * step], a.outline)) votes += l; else votes -= l;
    }
    const inward = votes >= 0 ? 1 : -1;
    const flat = mesh.uv.map((q) => fromEdge(q, sewnEdge, inward));
    // Its rest shape set in a curve (bend): round an axis out from the middle
    // of its sewn side, across the chord of that side, its sides down off its
    // face, the side the garment is on (the outline runs round anticlockwise
    // seen from its face, the one it shows: GarmentAttachment).
    let rest3: number[][] | undefined;
    if (a.bend && Math.abs(a.bend) > 1e-3) {
      const e0 = sewnEdge[0], e1 = sewnEdge[sewnEdge.length - 1], cl = Math.hypot(e1[0] - e0[0], e1[1] - e0[1]) || 1;
      const c = [(e1[0] - e0[0]) / cl, (e1[1] - e0[1]) / cl], mid = [(e0[0] + e1[0]) / 2, (e0[1] + e1[1]) / 2], R = Math.abs(a.bend), down = Math.sign(a.bend) * inward;
      rest3 = mesh.uv.map((q) => {
        const s0 = (q[0] - mid[0]) * c[0] + (q[1] - mid[1]) * c[1], w = -(q[0] - mid[0]) * c[1] + (q[1] - mid[1]) * c[0], th = s0 / R;
        const s1 = R * Math.sin(th);
        return [mid[0] + c[0] * s1 - c[1] * w, mid[1] + c[1] * s1 + c[0] * w, down * R * (1 - Math.cos(th))];
      });
    }
    const surface = hostSurface(x, hostTris, normalOf);
    const trimsOf = (uv: number[][]) => (a.trims ?? []).map((t) => {
      let local = 0, bd = Infinity;
      uv.forEach((q, i) => { const d = (q[0] - t.at[0]) ** 2 + (q[1] - t.at[1]) ** 2; if (d < bd) { bd = d; local = i; } });
      return { trim: { kind: t.kind, ...(t.size !== undefined ? { size: t.size } : {}), ...(t.rgba ? { rgba: t.rgba } : {}) } as GarmentTrim, local };
    });
    // Where it lies as worn (a piece detached from what made it): started so, sewn on there.
    if (worn) {
      const piece = wornPiece(a, idx, mesh, n, onSewn, stretch, runs, x, hostTris, normalOf, surface, toWorld, warnings, lips, form);
      if (piece) {
        const trims = trimsOf(mesh.uv);
        out.push({
          ...piece, ...(meshHoles ? { holes: meshHoles } : {}), rgba: a.rgba ?? colour, ...(a.rgba ? {} : { tint: 1 }), ...(a.material ? { material: a.material } : {}), ...(a.pattern ? { pattern: a.pattern } : {}),
          ...(a.materialOverrides ? { materialOverrides: a.materialOverrides } : {}), ...(a.grain !== undefined ? { grain: a.grain } : {}), ...(rest3 && !a.pressed ? { rest3 } : {}), ...(a.pressed ? { pressed: true } : {}),
          ...(selfStitches.length ? { selfStitches } : {}), ...(elasticRuns.length ? { elasticRuns } : {}), ...(trims.length ? { trims } : {}),
          source: `attached.${idx}`, ...(a.along !== undefined ? { sewnLine: a.along } : {}),
        });
      }
      continue;
    }
    // The garment's free edges (an edge of one triangle only).
    if (!freeEdges) { freeEdges = new Map(); for (let t = 0; t < hostTris.length; t += 3) for (let e = 0; e < 3; e++) { const i = hostTris[t + e], j = hostTris[t + ((e + 1) % 3)], key = i < j ? `${i},${j}` : `${j},${i}`; freeEdges.set(key, (freeEdges.get(key) ?? 0) + 1); } }
    const free = freeEdges;
    const others = clearOf.map((o) => hostSurface(o.x, o.tris, o.normalOf));
    // What is sewn on already, as surfaces to start clear of (a second
    // ruffle on the same hem, a tier over a tier): the heights over the
    // garment only see what lies over it, not what hangs past its edge.
    const priorPieces = [...below, ...out].filter((pc) => pc.tris.length);
    const priorFacing = priorPieces.map((pc) => (pc.facing?.length === pc.start.length ? pc.facing : pieceNormals(pc.start, pc.tris)));
    const prior = priorPieces.map((pc, j) => hostSurface(pc.start, pc.tris, (i) => priorFacing[j][i]));
    const priorThickness = priorPieces.map((pc) => resolveClothMaterial(fabricMaterial(pc.material ?? hostMaterial, fabrics), pc.materialOverrides).thickness);
    const clearOfPrior = (q: number[]) => prior.every((o, j) => {
      const h = o(q, 0.04);
      if (!h) return true;
      const req = Math.min(LIE_OFF, 0.8 * stackLayerOffset(priorThickness[j], pm.thickness));
      // When projecting onto a prior sheet, require positive outward clearance (+facing) so a stacked layer never starts inside an inner tier.
      if (h.side < 0.015) return h.h >= req;
      return Math.hypot(h.h, h.side) > req;
    });
    // Combined obstacle mesh (host garment + prior attached layers) for untangling so stacked tiers start with 0 crossings against each other.
    const obstacleMesh = priorPieces.length === 0 ? hostMesh : (() => {
      const ox = x.slice();
      const oTris = hostTris.slice();
      const oNorms: number[][] = x.map((_, i) => normalOf(i));
      for (let j = 0; j < priorPieces.length; j++) {
        const pc = priorPieces[j], baseOff = ox.length;
        for (let i = 0; i < pc.start.length; i++) { ox.push(pc.start[i]); oNorms.push(priorFacing[j][i]); }
        for (let t = 0; t < pc.tris.length; t++) oTris.push(baseOff + pc.tris[t]);
      }
      return { x: ox, tris: oTris, normalOf: (i: number) => oNorms[i] ?? [0, 0, 1] };
    })();
    let onOpening = false;
    runs.forEach(({ run, closed }, r) => {
      // Sewn to a garment's edge, its sewn side on the edge itself, as a seam
      // turned in holds it: stood off the edge's face as on a line drawn
      // across the cloth, a slit of what is under showed between them all
      // along (a cap's band and its peak).
      let onEdge = true;
      for (let k = 1; k < run.length && onEdge; k++) { const i = run[k - 1], j = run[k]; onEdge = free.get(i < j ? `${i},${j}` : `${j},${i}`) === 1; }
      // On the edge, a hair off its face rather than in it: started in it, the
      // edge's own points lay in the piece's first triangles (its sewn side
      // runs along the edge's chords at its own spacing), and every cloth
      // edge from them up the garment counted through it (a cap's peak, 120).
      const offBase = onEdge ? EDGE_OFF : SEWN_OFF;
      // Round a closed line, a span may run on across its start (from 0.9 to 0.1: across the front).
      const s1 = closed && sTo < s0 ? sTo + 1 : sTo;
      const line = lineAlong(orientRun(run, closed, x), closed, x, normalOf);
      // Worn over what the line goes round, if it goes round a part of the body.
      // Round none, straight out from the line.
      const axis = a.fit && limbs && closed ? limbThrough(run.map((p) => x[p]), limbs) ?? straightThrough(run.map((p) => x[p]), run.reduce((acc, p) => acc.map((v, k) => v + normalOf(p)[k]), [0, 0, 0]), limbs) : null;
      if (a.fit && !axis) warnings?.push(`attached[${idx}] '${a.name}': fit, but '${a.along}' is not a closed line; it hangs from it instead.`);
      // Round the whole of a closed line, its two ends a step apart rather than on top of each other.
      const gap = closed && s1 - s0 >= 1 ? step / Math.max(1e-6, line.length) : 0;
      for (let k = 0; k < copies; k++) {
        // Its share of the span. A sewn side longer than its share is
        // gathered into it; a shorter one is sewn at its own length in the
        // middle of it (cloth gathers onto a shorter line, it does not stretch onto a longer one).
        const g0 = s0 + ((s1 - s0) * k) / copies, g1 = s0 + ((s1 - s0) * (k + 1)) / copies - (k === copies - 1 ? gap : 0);
        // A board is not gathered either: it takes as much of the line as its
        // own sewn side, about the middle of its share, and the line eases onto
        // it (a cap's peak, 7% longer than the band it was given, crinkled the
        // band all along its seam).
        const own = sewnLen / Math.max(1e-6, line.length), half = (board ? Math.min(closed ? 1 - gap : 1, own) : Math.min(g1 - g0, own)) / 2, mid = (g0 + g1) / 2;
        const f0 = mid - half, f1 = mid + half;
        const name = `${a.name}${runs.length > 1 ? `_${r + 1}` : ''}${copies > 1 ? `_${k + 1}` : ''}`;
        const whole = closed && f1 - f0 + gap >= 0.999;
        const chordDir = unit(sub(line.at(f1).p, line.at(f0).p)) ?? line.at(f0).t;
        // Over what is sewn along this stretch of the line already, a layer
        // further off for each (two pieces' seams on one line lie one on the
        // other), scaled by the stacked fabrics' thicknesses; pieces sewn
        // beside it, along other stretches, not.
        const here = [0.1, 0.3, 0.5, 0.7, 0.9].map((t) => line.at(f0 + (f1 - f0) * t));
        let off = offBase;
        for (let j = 0; j < prior.length; j++) {
          const o = prior[j];
          const reach = Math.max(2 * STACK_NEAR, off + STACK_NEAR);
          const onStretch = here.some((L) => {
            const h = o(L.p, reach);
            if (!h) return false;
            const d = sub(h.p, L.p), dn = dot(d, L.n);
            const dLat = Math.hypot(d[0] - L.n[0] * dn, d[1] - L.n[1] * dn, d[2] - L.n[2] * dn);
            return dLat < STACK_NEAR && dn > -STACK_NEAR && dn < off + STACK_NEAR;
          });
          if (onStretch) off += stackLayerOffset(priorThickness[j], pm.thickness);
        }
        if (axis) {
          const start: number[][] = [], facing: number[][] = [], tacks: AddOnTack[] = [];
          // Round the whole of its line, each point round the part by its share
          // of the piece's width where it is (a tube that tapers closes round
          // the part all along, not only at its sewn side).
          const across = whole ? acrossShares(mesh.uv, flat, a.outline.map((q) => fromEdge(q, sewnEdge, inward)), sewnLen) : null;
          // For pushed-back pieces (e.g. a hood down), determine which side of the back (+Y) this piece's sewn span lies on
          // so front-center vertices sweep around their own side of the neck toward the back.
          let sideSign = 0;
          if (a.pushedBack) {
            const c0 = axis.path.at(axis.s0);
            let sumX = 0;
            for (const q of here) sumX += axis.fromWorld(q.p)[0] - c0[0];
            if (Math.abs(sumX) > 1e-3) sideSign = Math.sign(sumX);
          }
          mesh.uv.forEach((_, i) => {
            const { f: f0i, along: al0, away } = flat[i], f = across ? across[i].f : f0i, along = across ? 0 : al0;
            const L = line.at(f0 + (f1 - f0) * f);
            const w = a.pushedBack
              ? fitPointBack(axis, L.p, Math.max(0, away), along, [0, 1, 0], 2 * off, sideSign)
              : fitPoint(axis, L.p, Math.max(0, away), along, 2 * off, across ? across[i].width : 1);
            start.push(w.p);
            facing.push(unit(sub(w.p, w.c)) ?? L.n);
          });
          const tackAt = new Map<number, AddOnTack>();
          // Along an opening, on its one lip (or both).
          const sewnTo = lips(run, a.lip, start, onSewn);
          if (sewnTo.pick.size) onOpening = true;
          for (const i of onSewn) { const L = line.at(f0 + (f1 - f0) * flat[i].f), tk = nearestTack(L.p, sewnTo.tris, x, normalOf, off, false, i); tackAt.set(i, tk.tack); start[i] = tk.at; }
          raiseOverLine(onSewn, (i) => f0 + (f1 - f0) * flat[i].f, start, tackAt, line.verts, closed, off);
          tacks.push(...tackAt.values());
          const stitches = a.lip === 'both' ? otherLipStitches(sewnTo.rest, onSewn, start, x, step + off) : [];
          const retryBack = a.pushedBack ? () => {
            mesh.uv.forEach((_, i) => {
              if (onSewn.has(i)) return;
              const { f: f0i, along: al0, away } = flat[i], f = across ? across[i].f : f0i, along = across ? 0 : al0;
              const L = line.at(f0 + (f1 - f0) * f);
              const w = fitPointBack(axis, L.p, Math.max(0, away), along, [0, 1, 0], 2 * off, sideSign, 0.25);
              start[i] = w.p;
            });
          } : undefined;
          fitted.push({ name, relax: { start, uv: mesh.uv, tris: mesh.tris, fixed: onSewn, farFromSeam: new Set(mesh.uv.map((_, i) => i).filter((i) => flat[i].away > FIT_SEAM_NEAR)), tackTris: new Map([...tackAt].map(([i, t]) => [i, t.tri])) }, ...(retryBack ? { retryBack } : {}) });
          const trims = trimsOf(mesh.uv);
          out.push({ name, source: `attached.${idx}`, sewnLine: a.along, ...(trims.length ? { trims } : {}), rgba: a.rgba ?? colour, ...(a.rgba ? {} : { tint: 1 }), ...(a.material ? { material: a.material } : {}), ...(a.pattern ? { pattern: a.pattern } : {}), ...(a.materialOverrides ? { materialOverrides: a.materialOverrides } : {}), ...(a.grain !== undefined ? { grain: a.grain } : {}), ...(rest3 ? { rest3 } : {}), facing, uv: mesh.uv, tris: mesh.tris, outline: a.outline.flatMap((_, k) => mesh.edgeVerts[`s${k}`].slice(0, -1)), ...(meshHoles ? { holes: meshHoles } : {}), start, tacks, ...(stitches.length ? { stitches } : {}), ...(selfStitches.length ? { selfStitches } : {}), ...(elasticRuns.length ? { elasticRuns } : {}) });
          continue;
        }
        // Where each point hangs from the line, its offset along the line
        // kept. Past an end of a stretch, on the way the stretch goes as a
        // whole (where a line curves, its own way at an end points anywhere).
        // Round the whole of a closed line, distribute width evenly round the
        // loop when the outline flares past its sewn ends so they do not cross
        // over each other at the seam split.
        const across = whole && flat.some((q) => Math.abs(q.along) > 1e-4) ? acrossShares(mesh.uv, flat, a.outline.map((q) => fromEdge(q, sewnEdge, inward)), sewnLen) : null;
        const base: number[][] = [], onFace: number[][] = [], lineAt: ReturnType<typeof line.at>[] = [], hangs: { root: number[]; down: number[]; out: number[]; away: number }[] = [];
        // Across the line, the same side of it all along the stretch, the
        // side that is down by most of it: turned down point by point, a
        // piece off a line running down (where across it is level) was laid
        // out to one side and the other by turns (a strip down a jacket's
        // front, its cloth on both lips).
        const across3 = (L: ReturnType<typeof line.at>) => unit([L.t[1] * L.n[2] - L.t[2] * L.n[1], L.t[2] * L.n[0] - L.t[0] * L.n[2], L.t[0] * L.n[1] - L.t[1] * L.n[0]]) ?? DOWN;
        let rise = 0;
        for (let k = 0; k <= 20; k++) rise += across3(line.at(f0 + ((f1 - f0) * k) / 20))[2];
        // Level across it all along (a line drawn straight down, on the middle
        // or off it), neither side is down: then always the same one, to the
        // left of it as it runs down, seen from outside (the wearer's left on
        // a back, right on a front). Decided by the faint tilt its facets read
        // instead (a vent on the middle, 0.006 a sample), its cloth went to
        // whichever side the triangulation leaned to.
        const turnDown = rise > LEVEL_ACROSS * 21 ? -1 : 1;
        mesh.uv.forEach((_, i) => {
          const { f: f0i, along: al0, away } = flat[i], f = across && !onSewn.has(i) ? across[i].f : f0i, along = across ? 0 : al0;
          const L = line.at(f0 + (f1 - f0) * f);
          const hang = across3(L).map((v) => v * turnDown);
          // Down the garment's face where it slopes (over a chest, down a back,
          // off a flared hem: it starts lying near where it hangs); straight
          // down where the face is near level (a shoulder's top, where down
          // the face runs off along the shoulder).
          // Straight down; across the surface where the line itself runs more down than across.
          const down = Math.abs(L.t[2]) < 0.7 ? DOWN : hang;
          const aside = whole ? L.t : chordDir;
          base.push([0, 1, 2].map((c) => L.p[c] + L.n[c] * off + aside[c] * along + down[c] * away));
          lineAt.push(L);
          // Swung out about the line: off the face, square to how it hangs.
          const dn = dot(L.n, down), out = unit(L.n.map((v, c) => v - down[c] * dn)) ?? L.n;
          hangs.push({ root: [0, 1, 2].map((c) => L.p[c] + L.n[c] * off + aside[c] * along), down, out, away });
          // Laid on the garment instead: down its face from the line, however gently it slopes.
          const face = hang[2] < -1e-3 ? hang : DOWN;
          onFace.push([0, 1, 2].map((c) => L.p[c] + L.n[c] * off + aside[c] * along + face[c] * away));
        });
        // Then out from the garment, all of it together, as far as it takes
        // to start clear of it, of the body, and of what is sewn on already,
        // and sewn on over the sew time (stitched to the line's own points).
        // Each point pushed out onto the garment by itself instead, or the
        // piece stood out and dropped, its triangles started through the
        // garment wherever it curved.
        const horizontal = (v: number[]) => unit([v[0], v[1], 0]);
        const mean = [0, 0, 0];
        for (let m = 0; m <= 16; m++) { const h = horizontal(line.at(f0 + ((f1 - f0) * m) / 16).n); if (h) for (let c = 0; c < 3; c++) mean[c] += h[c]; }
        // Out its own way, level, round the whole of a closed line (a ruffle
        // round a hem); the stretch's way on a stretch of one, so it moves as
        // one piece, undistorted.
        const outward = lineAt.map((L) => (whole ? horizontal(L.n) : unit(mean)) ?? unit(mean) ?? L.n);
        const over = heightsOver([...below, ...out]), lie = (q: number[], n: number[]) => LIE_OFF + over(q, n);
        // Far enough round to see a point deep inside (from a neck's side straight down is inside the chest, a long way from any surface).
        const clearAt = (q: number[]) => { const hit = surface(q, 0.4); if (hit && hit.h <= lie(hit.p, hit.n)) return false; return clearOfPrior(q) && others.every((o) => { const h = o(q, 0.4); return !h || h.h > LIE_OFF; }); };
        // First swung out about its sewn line, as little as clears it, its
        // sewn side on the line, and let fall onto the garment before it is
        // first drawn (AddOnPiece.drop). Where no swing clears it (a hood off
        // a neck that curves round), moved out instead and sewn on.
        const swung = (i: number, th: number) => { const h = hangs[i], c0 = Math.cos(th), s0 = Math.sin(th); return h.root.map((v, c) => v + (c0 * h.down[c] + s0 * h.out[c]) * h.away); };
        // Where each point need only be lifted a little off what it hangs over
        // (a quilted chest's bumps), laid on it so: the lifts smoothed over the
        // piece, never under what a point needs. Lifts that small hardly
        // distort it, and it starts where it hangs, nothing to draw in (drawn
        // in from a hand's breadth off, a neckerchief swung up over itself).
        // Off the garment's face where it is sewn (up off a shoulder, out off a chest).
        // On an edge, a point a step off its sewn side cannot be clear of the
        // cloth it is sewn to: judged so, no start cleared and the piece was
        // pulled in from afar, its seam ragged.
        const atSeam = (i: number) => onSewn.has(i) || (onEdge && flat[i].away < 1.5 * LIE_OFF);
        const radial = lineAt.map((L) => L.n);
        const need = onFace.map((b, i) => {
          if (atSeam(i)) return 0;
          for (let d = 0; d <= LIFT_MAX + 1e-9; d += 0.004) if (clearAt(b.map((v, c) => v + radial[i][c] * d))) return d;
          return Infinity;
        });
        // Arranged turned about its line (ClothTurn): started so, let settle.
        const turned = turns.get(name) ?? turns.get(a.name);
        let lifted: number[][] | null = null;
        // A stray few that cannot be cleared so (by the garment's edge) do not stop it; the settle sees to them.
        const stray = need.filter((v) => !Number.isFinite(v)).length, few = Math.floor(STRAY * need.length);
        if (turned === undefined && stray <= few && LAY_ON) {
          for (let i = 0; i < need.length; i++) if (!Number.isFinite(need[i])) need[i] = LIFT_MAX;
          const nbr: number[][] = base.map(() => []);
          for (let t = 0; t < mesh.tris.length; t += 3) for (let e = 0; e < 3; e++) nbr[mesh.tris[t + e]].push(mesh.tris[t + ((e + 1) % 3)]);
          let lift = need.slice();
          for (let it = 0; it < 30; it++) lift = lift.map((_, i) => (onSewn.has(i) ? 0 : Math.max(need[i], nbr[i].reduce((acc, j) => acc + lift[j], 0) / Math.max(1, nbr[i].length))));
          const at = onFace.map((b, i) => b.map((v, c) => v + radial[i][c] * lift[i]));
          if (at.filter((q, i) => !atSeam(i) && !clearAt(q)).length <= few) lifted = at;
        }
        let swing = turned !== undefined ? (turned * Math.PI) / 180 : lifted ? 0 : -1;
        if (!lifted && turned === undefined) for (let th = 0; th <= Math.PI / 2 + 1e-9; th += Math.PI / 30) if (base.every((_, i) => atSeam(i) || clearAt(swung(i, th)))) { swing = th; break; }
        // Started as it would rest: of hanging and swung out about its line,
        // whichever takes least energy to hold (bent, by its own stiffness;
        // raised, by its weight). A soft piece hangs; a stiff one cut to stand
        // (a cap's peak, a brim, an interfaced collar) starts standing, and
        // the settle keeps it there. Started hanging, a peak sat jammed down
        // over the eyes, too stiff to bend back up and nothing to make it.
        if (turned === undefined && (lifted || swing >= 0)) {
          // Each relaxed to its cut lengths first (its sewn side held): laid out
          // from its line, a curved piece's corners came out folded, and every
          // start read as bent.
          const hangs = relaxed(lifted ?? base.map((_, i) => swung(i, swing)), mesh, onSewn);
          let bestE = restEnergy(hangs, mesh.tris, pm), bestTh = -1, bestAt: number[][] | null = null;
          // On past square to the face: where the face slopes back (a forehead
          // under a cap's band), the one start a peak lies in unbent, level,
          // is beyond 90 deg from hanging; stopped at 90, it started (and its
          // seam rested) pitched down over the eyes.
          for (let th = Math.max(swing, 0) + Math.PI / 24; th <= (3 * Math.PI) / 4 + 1e-9; th += Math.PI / 24) {
            const at = relaxed(base.map((_, i) => swung(i, th)), mesh, onSewn);
            if (!at.every((q, i) => atSeam(i) || clearAt(q))) continue;
            const e = restEnergy(at, mesh.tris, pm);
            if (e < bestE) { bestE = e; bestTh = th; bestAt = at; }
          }
          if (bestTh >= 0 && bestAt) { lifted = bestAt; swing = bestTh; }
        }
        let clear = 0;
        if (swing < 0) while (clear < 0.6 && !base.every((b, i) => clearAt(b.map((v, c) => v + outward[i][c] * clear)))) clear += 0.01;
        const start = lifted ?? (swing >= 0 ? base.map((_, i) => swung(i, swing)) : base.map((b, i) => b.map((v, c) => v + outward[i][c] * clear)));
        // Its sewn side on the line where it starts there; else stitched to the line's points and sewn on over the sew time.
        const tacks: AddOnTack[] = [], stitches: { local: number; particle: number; sew: boolean }[] = [];
        const pushedStart = swing < 0 && clear >= 0.005 ? start.map((q) => q.slice()) : null;
        // Started stretched past its cut lengths (hung by one way for the whole of a
        // stretch along a line that curves: a cape round the back of the
        // neck, stretched by half): sewn on its line where it starts, and
        // drawn to its cut lengths with the fitted ones, clear of what it hangs over.
        const toCut = turned === undefined && !board && startStrain(start, mesh) > HUNG_STRAIN;
        const tackAt = new Map<number, AddOnTack>();
        // Along an opening, on the lip it laps over the opening from, or the one named (or both), as laid out from its line.
        const sewnTo = lips(run, a.lip, base, onSewn);
        if (sewnTo.pick.size) onOpening = true;
        for (const i of onSewn) {
          if (toCut || swing >= 0 || clear < 0.005) { const tk = nearestTack(lineAt[i].p, sewnTo.tris, x, normalOf, off, false, i); tackAt.set(i, tk.tack); start[i] = tk.at; }
          else stitches.push({ local: i, particle: sewnTo.pick.get(lineAt[i].particle) ?? lineAt[i].particle, sew: true });
        }
        if (a.lip === 'both') stitches.push(...otherLipStitches(sewnTo.rest, onSewn, start, x, step + off + clear));
        raiseOverLine(new Set(tackAt.keys()), (i) => f0 + (f1 - f0) * flat[i].f, start, tackAt, line.verts, closed, off);
        tacks.push(...tackAt.values());
        const tackTris = new Map([...tackAt].map(([i, t]) => [i, t.tri]));
        // Hung through itself, the host, or a prior attached tier (a long ruffle gathered onto a short line, a swung flared cape, or stacked tutu tiers), put right where it crosses.
        if (!pushedStart) untangle([{ start, uv: mesh.uv, tris: mesh.tris, fixed: tackAt.size ? onSewn : new Set(), farFromSeam: new Set(), tackTris }], () => {}, obstacleMesh);
        if (toCut) {
          fitted.push({
            name, hung: true,
            relax: { start, uv: mesh.uv, tris: mesh.tris, fixed: onSewn, farFromSeam: new Set(mesh.uv.map((_, i) => i).filter((i) => flat[i].away > FIT_SEAM_NEAR)), tackTris },
            ...(pushedStart ? { fallback: { start: pushedStart, stitches: [...onSewn].map((i) => ({ local: i, particle: lineAt[i].particle, sew: true })) } } : {}),
          });
        } else if (pushedStart) {
          untangle([{ start, uv: mesh.uv, tris: mesh.tris, fixed: new Set(), farFromSeam: new Set() }], () => {}, obstacleMesh);
        }
        // Outward normal of the attached sheet: at swing = 0 (hanging) it faces +out away from the garment;
        // swung out by `swing` (e.g. ~90 deg for a level cap visor or hat brim) it rotates with the sheet to
        // cos(swing)*out - sin(swing)*down (+Z upward on a visor, instead of grazing ~90 deg against the crown).
        let facing = hangs.map((h, i) => {
          if (swing < 0) return outward[i];
          const c0 = Math.cos(swing), s0 = Math.sin(swing);
          return unit([c0 * h.out[0] - s0 * h.down[0], c0 * h.out[1] - s0 * h.down[1], c0 * h.out[2] - s0 * h.down[2]]) ?? h.out;
        });
        if (swing >= 0 && Math.cos(swing) < -0.5 && others.length) {
          let bodyAlign = 0;
          start.forEach((q, i) => {
            if (atSeam(i)) return;
            const hit = others[0](q, 0.25);
            if (hit) bodyAlign += dot(facing[i], hit.n);
          });
          if (bodyAlign < 0) facing = facing.map((f) => [-f[0], -f[1], -f[2]]);
        }
        const trims = trimsOf(mesh.uv);
        out.push({ name, source: `attached.${idx}`, sewnLine: a.along, ...(trims.length ? { trims } : {}), rgba: a.rgba ?? colour, ...(a.rgba ? {} : { tint: 1 }), ...(a.material ? { material: a.material } : {}), ...(a.pattern ? { pattern: a.pattern } : {}), ...(a.materialOverrides ? { materialOverrides: a.materialOverrides } : {}), ...(a.grain !== undefined ? { grain: a.grain } : {}), ...(rest3 ? { rest3 } : {}), facing, uv: mesh.uv, tris: mesh.tris, outline: a.outline.flatMap((_, k) => mesh.edgeVerts[`s${k}`].slice(0, -1)), ...(meshHoles ? { holes: meshHoles } : {}), start, tacks, ...(stitches.length ? { stitches } : {}), ...(swing > 1e-6 ? { drop: true } : {}), ...(selfStitches.length ? { selfStitches } : {}), ...(elasticRuns.length ? { elasticRuns } : {}) });
      }
    });
    if (a.lip && !onOpening) warnings?.push(`attached[${idx}] '${a.name}': lip '${a.lip}', but '${a.along}' is not an opening (it has one side); sewn along it as it is.`);
  }
  // Pieces sewn to each other.
  for (const { from, jn } of later) {
    const A = built.get(from), B = built.get(jn.with!), pa = out.find((p) => p.name === from), pb = out.find((p) => p.name === jn.with);
    if (!A || !B || !pa || !pb) continue;
    const ia = (v: number) => ((Math.round(v) % A.n) + A.n) % A.n, ib = (v: number) => ((Math.round(v) % B.n) + B.n) % B.n;
    const sb = B.stretch(ib(jn.b[0]), ib(jn.b[1]));
    for (const [v, w] of pairByFraction(A.stretch(ia(jn.a[0]), ia(jn.a[1])), jn.reversed ? [...sb].reverse() : sb)) (pa.joinTo ??= []).push({ local: v, piece: pb.name, at: w });
  }
  // The fitted ones drawn to their cut lengths, their joins (to themselves, to each other) closed, clear of the body and garment.
  if (fitted.length) {
    const at = new Map(fitted.map((f, k) => [f.name, k]));
    const pairs: [number, number, number, number][] = [];
    for (const [k, f] of fitted.entries()) {
      const pc = out.find((p) => p.name === f.name)!;
      for (const [v, w] of pc.selfStitches ?? []) pairs.push([k, v, k, w]);
      for (const j of pc.joinTo ?? []) { const kb = at.get(j.piece); if (kb !== undefined) pairs.push([k, j.local, kb, j.at]); }
    }
    const garment = hostSurface(x, hostTris, normalOf), clear = clearOf.map((o) => hostSurface(o.x, o.tris, o.normalOf));
    // A hung piece drawn to its cut lengths alone, and left as it hung if
    // that folds it through itself (a hood hung at its own size has nowhere
    // to go but folds, which only the cloth itself finds).
    for (const f of fitted) {
      if (!f.hung) continue;
      const was = f.relax.start.map((q) => q.slice());
      if (!relaxFitted([f.relax], [], clear, garment, FIT_CLEAR, 150, hostMesh)) {
        if (f.fallback) {
          const pc = out.find((p) => p.name === f.name)!;
          f.relax.start.forEach((q, i) => { for (let k = 0; k < 3; k++) q[k] = f.fallback!.start[i][k]; });
          pc.tacks = [];
          pc.stitches = f.fallback.stitches;
          untangle([{ start: f.relax.start, uv: f.relax.uv, tris: f.relax.tris, fixed: new Set(), farFromSeam: new Set() }], () => {}, hostMesh);
        } else {
          f.relax.start.forEach((q, i) => { for (let k = 0; k < 3; k++) q[k] = was[i][k]; });
        }
      }
    }
    const worn = fitted.filter((f) => !f.hung), wornAt = new Map(worn.map((f, k) => [f.name, k]));
    const wornPairs = pairs.flatMap(([ka, a, kb, b]) => { const ia = wornAt.get(fitted[ka].name), ib = wornAt.get(fitted[kb].name); return ia !== undefined && ib !== undefined ? [[ia, a, ib, b] as [number, number, number, number]] : []; });
    const anyPushed = list.some((a) => a.fit && a.pushedBack);
    if (worn.length) {
      const relaxList = worn.map((f) => f.relax);
      const ok = relaxFitted(relaxList, wornPairs, clear, garment, FIT_CLEAR, anyPushed ? 200 : 150, hostMesh);
      if (!ok && worn.some((f) => f.retryBack)) {
        for (const f of worn) f.retryBack?.();
        relaxFitted(relaxList, wornPairs, clear, garment, FIT_CLEAR, 200, hostMesh);
      }
    }
  }
  return out;
}

/**
 * Each point's share of the piece's width at its distance from its sewn side
 * (0 at one side of the outline there, 1 at the other), and that width over
 * its sewn side's: the piece laid out
 * along its sewn side: by how far along it (`f` of `len`, and past it) and away.
 */
function acrossShares(uv: number[][], flat: { f: number; along: number; away: number }[], outline: { f: number; along: number; away: number }[], len: number): { f: number; width: number }[] {
  const P = outline.map((q) => [q.f * len + q.along, q.away]);
  return uv.map((_, i) => {
    const c = flat[i].f * len + flat[i].along, a = flat[i].away, cuts: number[] = [];
    for (let k = 0; k < P.length; k++) {
      const p = P[k], q = P[(k + 1) % P.length];
      if ((p[1] > a) === (q[1] > a) || Math.abs(q[1] - p[1]) < 1e-12) continue;
      cuts.push(p[0] + ((a - p[1]) / (q[1] - p[1])) * (q[0] - p[0]));
    }
    if (cuts.length < 2) return { f: flat[i].f, width: 1 };
    const lo = Math.min(...cuts), hi = Math.max(...cuts);
    return hi - lo > 1e-9 ? { f: Math.max(0, Math.min(1, (c - lo) / (hi - lo))), width: (hi - lo) / len } : { f: flat[i].f, width: 1 };
  });
}

/**
 * A piece's tacked sewn side raised over its line's own points between two
 * of its (`at`: where along the line each is): a chord cut under a point
 * where the line rises (over a shoulder), and the garment's edge there ran
 * through the piece's first triangles.
 */
function raiseOverLine(sewnPts: Set<number>, at: (i: number) => number, start: number[][], tackAt: Map<number, AddOnTack>, verts: { f: number; p: number[]; n: number[] }[], closed: boolean, off: number) {
  const order = [...sewnPts].sort((p, q) => at(p) - at(q));
  for (let k = 1; k < order.length; k++) {
    const A = order[k - 1], B = order[k], fa = at(A), fb = at(B);
    for (const v of verts) {
      const fv = v.f < fa - 1e-9 && closed ? v.f + 1 : v.f;
      if (fv <= fa || fv >= fb) continue;
      const t = (fv - fa) / Math.max(1e-9, fb - fa), c = start[A].map((q, j) => q + (start[B][j] - q) * t), sag = dot(sub(v.p, c), v.n);
      if (sag + off <= 0) continue;
      for (const e of [A, B]) { start[e] = start[e].map((q, j) => q + v.n[j] * (sag + off)); tackAt.get(e)!.offset += sag + off; }
    }
  }
}

/** How far a start is stretched past its cut lengths: the 95th percentile of its edges' stretch (squeezed, a gathered piece, counts as none). */
function startStrain(p: number[][], mesh: { uv: number[][]; tris: number[] }): number {
  const r: number[] = [];
  for (let t = 0; t < mesh.tris.length; t += 3) for (let e = 0; e < 3; e++) {
    const a = mesh.tris[t + e], b = mesh.tris[t + ((e + 1) % 3)], l = Math.hypot(mesh.uv[a][0] - mesh.uv[b][0], mesh.uv[a][1] - mesh.uv[b][1]);
    if (l > 1e-9) r.push(Math.max(0, Math.hypot(...sub(p[a], p[b]) as [number, number, number]) / l - 1));
  }
  r.sort((u, v) => u - v);
  return r[Math.floor(0.95 * (r.length - 1))] ?? 0;
}

/** A piece's normals at its points, from its triangles as they start. */
function pieceNormals(p: number[][], tris: number[]): number[][] {
  const n = p.map(() => [0, 0, 0]);
  for (let t = 0; t < tris.length; t += 3) {
    const a = tris[t], b = tris[t + 1], c = tris[t + 2], u = sub(p[b], p[a]), v = sub(p[c], p[a]);
    const f = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    for (const i of [a, b, c]) for (let k = 0; k < 3; k++) n[i][k] += f[k];
  }
  return n.map((v) => unit(v) ?? [0, 0, 1]);
}

/** Two runs of points paired by fraction along each, every point of the longer to the nearest of the shorter: as a seam sews them. */
function pairByFraction(A: number[], B: number[]): [number, number][] {
  if (A.length < 2 || B.length < 2) return [];
  const [long, short, flip] = A.length >= B.length ? [A, B, false] : [B, A, true];
  const out: [number, number][] = [], seen = new Set<string>();
  long.forEach((v, k) => {
    const w = short[Math.round((k / (long.length - 1)) * (short.length - 1))];
    const key = `${v},${w}`;
    if (!seen.has(key)) { seen.add(key); out.push(flip ? [w, v] : [v, w]); }
  });
  return out;
}

/**
 * The stretch of an outline along its top (as drawn, hanging): its longest
 * run of points within a sliver of its highest. What is sewn, for a piece
 * drawn or imported as it hangs.
 */
export function topStretch(outline: [number, number][]): [number, number] {
  const n = outline.length;
  const vs = outline.map((q) => q[1]), top = Math.max(...vs), low = Math.min(...vs);
  const near = vs.map((v) => v >= top - 0.03 * Math.max(1e-6, top - low));
  let best: [number, number] = [0, 1], bestLen = -1;
  for (let i = 0; i < n; i++) {
    if (!near[i] || near[(i - 1 + n) % n]) continue;
    let j = i, len = 0;
    while (near[(j + 1) % n] && (j + 1) % n !== i) { len += Math.hypot(outline[(j + 1) % n][0] - outline[j % n][0], outline[(j + 1) % n][1] - outline[j % n][1]); j++; }
    if (len > bestLen && j > i) { bestLen = len; best = [i, j % n]; }
  }
  // Round the whole outline near the top (every point): its first side.
  return bestLen < 0 ? [0, 1] : best;
}

/**
 * Roughly the energy a piece holds in a shape: bending, by its stiffness
 * (E t^3 / 12(1 - nu^2)) and the angle between each pair of its triangles,
 * and its weight's height. Only to tell one start from another.
 */
function restEnergy(x: number[][], tris: number[], m: { young: number; thickness: number; poisson: number; arealDensity: number; bendFactor?: number }): number {
  const kb = clothBendRigidity(m) / (1 - m.poisson * m.poisson);
  const normal: number[][] = [], area: number[] = [], edge = new Map<string, number[]>();
  let weight = 0;
  for (let t = 0; t < tris.length; t += 3) {
    const [a, b, c] = [tris[t], tris[t + 1], tris[t + 2]];
    const n = [0, 0, 0], u = sub(x[b], x[a]), v = sub(x[c], x[a]);
    n[0] = u[1] * v[2] - u[2] * v[1]; n[1] = u[2] * v[0] - u[0] * v[2]; n[2] = u[0] * v[1] - u[1] * v[0];
    const A = Math.hypot(n[0], n[1], n[2]) / 2;
    normal.push(unit(n) ?? [0, 0, 1]); area.push(A);
    weight += m.arealDensity * A * 9.81 * (x[a][2] + x[b][2] + x[c][2]) / 3;
    for (const [p, q] of [[a, b], [b, c], [c, a]]) { const k = p < q ? `${p},${q}` : `${q},${p}`; (edge.get(k) ?? edge.set(k, []).get(k)!).push(t / 3); }
  }
  let bend = 0;
  for (const [k, ts] of edge) {
    if (ts.length !== 2) continue;
    const [p, q] = k.split(',').map(Number), l2 = (x[p][0] - x[q][0]) ** 2 + (x[p][1] - x[q][1]) ** 2 + (x[p][2] - x[q][2]) ** 2;
    const phi = Math.acos(Math.max(-1, Math.min(1, dot(normal[ts[0]], normal[ts[1]]))));
    bend += (3 * l2 * phi * phi) / Math.max(1e-12, area[ts[0]] + area[ts[1]]);
  }
  return 0.5 * kb * bend + weight;
}

/** Positions drawn toward the piece's cut lengths (its flat edges), a few passes, `fixed` points held. */
function relaxed(x: number[][], mesh: { uv: number[][]; tris: number[] }, fixed: Set<number>): number[][] {
  const p = x.map((q) => q.slice()), edges: [number, number, number][] = [], seen = new Set<string>();
  for (let t = 0; t < mesh.tris.length; t += 3) for (let e = 0; e < 3; e++) {
    const a = mesh.tris[t + e], b = mesh.tris[t + ((e + 1) % 3)], k = a < b ? `${a},${b}` : `${b},${a}`;
    if (seen.has(k)) continue;
    seen.add(k);
    edges.push([a, b, Math.hypot(mesh.uv[a][0] - mesh.uv[b][0], mesh.uv[a][1] - mesh.uv[b][1])]);
  }
  for (let it = 0; it < RELAX_PASSES; it++) for (const [a, b, l] of edges) {
    const wa = fixed.has(a) ? 0 : 1, wb = fixed.has(b) ? 0 : 1;
    if (!wa && !wb) continue;
    const d = sub(p[b], p[a]), len = Math.hypot(d[0], d[1], d[2]);
    if (len < 1e-12) continue;
    const c = (len - l) / len / (wa + wb);
    for (let k = 0; k < 3; k++) { p[a][k] += wa * c * d[k]; p[b][k] -= wb * c * d[k]; }
  }
  return p;
}

/** Whether a flat point is inside an outline (even-odd). */
function insideOutline(q: number[], poly: [number, number][]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > q[1]) !== (yj > q[1]) && q[0] < ((xj - xi) * (q[1] - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Nearest point to `q` on a polyline of particles. */
function nearestOnRun(q: number[], run: number[], closed: boolean, x: number[][]): { p: number[]; d: number } {
  let best = { p: x[run[0]], d: Infinity };
  const m = closed ? run.length : run.length - 1;
  for (let k = 0; k < m; k++) {
    const a = x[run[k]], b = x[run[(k + 1) % run.length]], ab = sub(b, a), l2 = dot(ab, ab);
    const t = l2 > 1e-14 ? Math.max(0, Math.min(1, dot(sub(q, a), ab) / l2)) : 0;
    const p = [a[0] + ab[0] * t, a[1] + ab[1] * t, a[2] + ab[2] * t], d = Math.hypot(...sub(p, q));
    if (d < best.d) best = { p, d };
  }
  return best;
}

/**
 * Where a worn piece's sewn side goes round a closed line, if it goes round
 * the whole of it (as long as most of it): each of its points by its share of
 * the side's flat length, from where its first point is nearest, the way its
 * points run round. Null otherwise.
 */
function roundLine(a: GarmentAttachment, n: number, stretch: (i: number, j: number) => number[], uv: number[][], start: number[][], run: number[], x: number[][]): Map<number, number[]> | null {
  const ix = (v: number) => ((Math.round(v) % n) + n) % n, [i0, i1] = (a.sewn ?? [0, 1]).map(ix);
  if (i0 === i1) return null;
  const side = stretch(i0, i1), cum = [0];
  for (let k = 1; k < side.length; k++) cum.push(cum[k - 1] + Math.hypot(uv[side[k]][0] - uv[side[k - 1]][0], uv[side[k]][1] - uv[side[k - 1]][1]));
  const S = cum[cum.length - 1], pts = [...run, run[0]].map((p) => x[p]), arc = [0];
  for (let k = 1; k < pts.length; k++) arc.push(arc[k - 1] + Math.hypot(...sub(pts[k], pts[k - 1]) as [number, number, number]));
  const L = arc[arc.length - 1];
  if (S < 0.8 * L || L < 1e-6) return null;
  const arcOf = (q: number[]) => {
    let best = { s: 0, d: Infinity };
    for (let k = 1; k < pts.length; k++) {
      const ab = sub(pts[k], pts[k - 1]), l2 = dot(ab, ab), t = l2 > 1e-14 ? Math.max(0, Math.min(1, dot(sub(q, pts[k - 1]), ab) / l2)) : 0;
      const d = Math.hypot(...sub(q, pts[k - 1].map((v, c) => v + ab[c] * t)) as [number, number, number]);
      if (d < best.d) best = { s: arc[k - 1] + t * (arc[k] - arc[k - 1]), d };
    }
    return best.s;
  };
  const at = (s0: number) => {
    const s = ((s0 % L) + L) % L;
    let k = 1;
    while (k < arc.length - 1 && arc[k] < s) k++;
    const t = (s - arc[k - 1]) / Math.max(1e-12, arc[k] - arc[k - 1]);
    return pts[k - 1].map((v, c) => v + (pts[k][c] - v) * t);
  };
  const s0 = arcOf(start[side[0]]), q = side[Math.floor(side.length / 4)], sq = arcOf(start[q]), fq = cum[Math.floor(side.length / 4)] / S;
  const fwd = ((((sq - s0) % L) + L) % L) / L, way = Math.abs(fwd - fq) <= Math.abs(1 - fwd - fq) ? 1 : -1;
  return new Map(side.map((p, k) => [p, at(s0 + way * (cum[k] / S) * L)]));
}

/**
 * A piece placed as worn (GarmentAttachment.worn): each point where the
 * samples put it; its sewn side onto its line where nearest it (`along`),
 * or onto the garment under it; its `tacked` stretches onto the garment
 * under them; and, if it `lies`, the rest held on the garment it lies over.
 * Not hung, swung or relaxed: it starts in the shape it was.
 */
function wornPiece(
  a: GarmentAttachment, idx: number, mesh: { uv: number[][]; tris: number[]; edgeVerts: Record<string, number[]> }, n: number, onSewn: Set<number>,
  stretch: (i: number, j: number) => number[], runs: { run: number[]; closed: boolean }[], x: number[][], hostTris: number[], normalOf: (p: number) => number[],
  surface: ReturnType<typeof hostSurface>, toWorld: (p: number[]) => number[], warnings?: string[], lips?: ReturnType<typeof openingLips>, form?: BodyFormMeasurements,
): AddOnPiece | null {
  const at = wornInterpolator(resolveWornPoints(a.worn!, form).map((q) => [q[0], q[1], ...toWorld([q[2], q[3], q[4]])]));
  if (!at) { warnings?.push(`attached[${idx}] '${a.name}': worn needs three points or more, not all in a line; it was not placed.`); return null; }
  const start = mesh.uv.map((q) => at(q));
  const ix = (v: number) => ((Math.round(v) % n) + n) % n;
  const tackedPts = new Set<number>();
  for (const [i, j] of a.tacked ?? []) for (const l of stretch(ix(i), ix(j))) tackedPts.add(l);
  // On its line where nearest: the run of it nearest the sewn side.
  let run: { run: number[]; closed: boolean } | null = null;
  if (runs.length && onSewn.size) {
    let bd = Infinity;
    for (const r of runs) { let d = 0; for (const i of onSewn) d += nearestOnRun(start[i], r.run, r.closed, x).d; if (d < bd) { bd = d; run = r; } }
  }
  const freeEdge = new Map<string, number>();
  for (let t = 0; t < hostTris.length; t += 3) for (let e = 0; e < 3; e++) { const i = hostTris[t + e], j = hostTris[t + ((e + 1) % 3)], k = i < j ? `${i},${j}` : `${j},${i}`; freeEdge.set(k, (freeEdge.get(k) ?? 0) + 1); }
  let onEdge = !!run;
  if (run) for (let k = 1; k < run.run.length && onEdge; k++) { const i = run.run[k - 1], j = run.run[k]; onEdge = freeEdge.get(i < j ? `${i},${j}` : `${j},${i}`) === 1; }
  const tacks: AddOnTack[] = [];
  const moved = new Map<number, number[]>();
  // Round the whole of a closed line (a sleeve's cap round its armhole), its
  // sewn side laid round it evenly by its length, from where it starts: each
  // point to its nearest, several came to one point where the line turns,
  // and the cloth between them folded to nothing.
  const evenly = run && run.closed ? roundLine(a, n, stretch, mesh.uv, start, run.run, x) : null;
  // Along an opening, on the lip it laps over the opening from as it lies, or the one named (or both).
  const sewnTo = run && lips ? lips(run.run, a.lip, start, onSewn) : null;
  if (a.lip && !sewnTo?.pick.size) warnings?.push(`attached[${idx}] '${a.name}': lip '${a.lip}', but ${a.along ? `'${a.along}' is not an opening (it has one side)` : 'it is sewn where it lies, along no line'}; sewn on as it is.`);
  for (const i of onSewn) {
    const q = evenly?.get(i) ?? (run ? nearestOnRun(start[i], run.run, run.closed, x).p : start[i]);
    const tk = nearestTack(q, sewnTo?.tris ?? hostTris, x, normalOf, run && onEdge ? EDGE_OFF : SEWN_OFF, false, i);
    tacks.push(tk.tack); moved.set(i, sub(tk.at, start[i])); start[i] = tk.at;
  }
  const stitches = a.lip === 'both' && sewnTo ? otherLipStitches(sewnTo.rest, onSewn, start, x, EDGE_OFF + run!.run.slice(1).reduce((m, p, k) => Math.max(m, Math.hypot(...sub(x[p], x[run!.run[k]]))), 0)) : [];
  // The cloth by its seam follows its seam onto the line, less further from
  // it (a sleeve drafted for an armhole a little off this one): moved alone,
  // the seam drew its first rows through the garment beside it.
  if (moved.size) {
    const seam = [...moved.keys()];
    mesh.uv.forEach((u, j) => {
      if (onSewn.has(j)) return;
      let best = seam[0], bd = Infinity;
      for (const i of seam) { const d = Math.hypot(mesh.uv[i][0] - u[0], mesh.uv[i][1] - u[1]); if (d < bd) { bd = d; best = i; } }
      const t = Math.max(0, 1 - bd / SEAM_FOLLOW), w = t * t * (3 - 2 * t), m = moved.get(best)!;
      if (w > 0) start[j] = start[j].map((v, k) => v + m[k] * w);
    });
    // Off the garment's outside where it now lies over it, and put right where it crosses itself.
    const keep = () => mesh.uv.forEach((_, j) => {
      if (onSewn.has(j)) return;
      const hit = surface(start[j], 0.03);
      if (hit && hit.h < SEWN_OFF && hit.side < 0.5 * SEWN_OFF && hit.h > -0.02) start[j] = hit.p.map((v, k) => v + hit.n[k] * SEWN_OFF);
    });
    keep();
    untangle([{ start, uv: mesh.uv, tris: mesh.tris, fixed: onSewn, farFromSeam: new Set() }], keep);
  }
  for (const i of tackedPts) {
    if (onSewn.has(i)) continue;
    const tk = nearestTack(start[i], hostTris, x, normalOf, SEWN_OFF, false, i);
    tacks.push(tk.tack); start[i] = tk.at;
  }
  // Held where it lies on the garment, as far off it as it is: not moved, only kept from sliding or sinking.
  if (a.lies) {
    start.forEach((q, i) => {
      if (onSewn.has(i) || tackedPts.has(i)) return;
      const hit = surface(q, 0.03);
      if (!hit || hit.h < 0 || hit.h > LIES_WITHIN) return;
      const tk = nearestTack(q, hostTris, x, normalOf, Math.max(SEWN_OFF, hit.h), true, i);
      tacks.push(tk.tack);
      if (hit.h < SEWN_OFF) start[i] = tk.at;
    });
  }
  // Which way it faces: its own triangles' way round, turned to face out where it is sewn on.
  const facing = start.map(() => [0, 0, 0]);
  for (let t = 0; t < mesh.tris.length; t += 3) {
    const [i, j, k] = [mesh.tris[t], mesh.tris[t + 1], mesh.tris[t + 2]], u = sub(start[j], start[i]), v = sub(start[k], start[i]);
    const f = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    for (const p of [i, j, k]) for (let c = 0; c < 3; c++) facing[p][c] += f[c];
  }
  let agree = 0;
  for (const tk of tacks) { const nv = [0, 1, 2].map((c) => tk.bary.reduce((acc, b, m) => acc + b * normalOf(tk.tri[m])[c], 0)); agree += dot(facing[tk.local], nv); }
  if (!tacks.length) start.forEach((q, i) => { const hit = surface(q, 0.2); if (hit) agree += dot(facing[i], hit.n) * Math.sign(hit.h || 1); });
  const sign = agree < 0 ? -1 : 1;
  return {
    name: a.name, rgba: [0, 0, 0, 1], uv: mesh.uv, tris: mesh.tris,
    outline: Array.from({ length: n }, (_, k) => mesh.edgeVerts[`s${k}`].slice(0, -1)).flat(),
    start, tacks, ...(stitches.length ? { stitches } : {}), facing: facing.map((f) => unit(f.map((c) => c * sign)) ?? [0, 0, 1]),
  };
}

/**
 * A piece's own mesh as it was made (GarmentAttachment.wornTris), while its
 * outline is still the first of its samples: its points kept, not meshed
 * afresh. Null once its outline is drawn otherwise.
 */
function keptMesh(a: GarmentAttachment): { uv: number[][]; tris: number[]; edgeVerts: Record<string, number[]> } | null {
  const w = a.worn, t = a.wornTris, n = a.outline.length;
  if (!w || !t?.length || n > w.length) return null;
  for (let k = 0; k < n; k++) if (Math.abs(w[k][0] - a.outline[k][0]) > 1e-7 || Math.abs(w[k][1] - a.outline[k][1]) > 1e-7) return null;
  const edgeVerts: Record<string, number[]> = {};
  for (let k = 0; k < n; k++) edgeVerts[`s${k}`] = [k, (k + 1) % n];
  return { uv: w.map((q) => [q[0], q[1]]), tris: t.slice(), edgeVerts };
}

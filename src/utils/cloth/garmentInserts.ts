/**
 * Pieces let into slits (GarmentDraft.inserts): a gusset, a godet, any
 * outline. Each is cut flat to its own outline, never modelled on the body:
 * its rest shape is its cut. The slit runs along one of the garment's lines,
 * as long as the outline between its two ends; the shell is opened there to
 * the outline laid on the cloth (cutInserts), and the outline's two sides
 * between its ends become the slit's two lips' own points, as a seam's two
 * sides share theirs (insertPieces).
 *
 * Generic: any shape, any line, any garment. The plan gives a woven cut-on
 * sleeve an underarm gusset (garmentPlan's autoInserts); a draft may list its
 * own, replace the plan's by name, or say none (`inserts: false`).
 */

import type { BodyFormMeasurements, GarmentDraft, GarmentInsert } from '../../types/cloth';
import { resolveGarmentPoint } from './garmentPoint';
import { linePicks } from './clothNames';
import { splitAlong } from './garmentSurface';
import { orientRun } from './garmentAttached';
import { meshOutline } from './clothMesh';
import type { AddOnPiece } from './garmentAddOns';
import { contourStep, edgeStep, findCrossings, regionStep, untangleMesh } from './clothUntangle';

type V3 = number[];
type Line = { name: string; path: number[]; open?: boolean };
const sub = (a: V3, b: V3) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V3, b: V3) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (a: V3) => { const l = Math.hypot(a[0], a[1], a[2]); return l > 1e-12 ? [a[0] / l, a[1] / l, a[2] / l] : [0, 0, 1]; };
/** How far past a line's end, over the slit's length, an insert asked for at the end runs on. */
const EDGE_PAST = 0.08;
/** How far inside the cloth's face an insert's own points start, metres. */
const SET_IN = 0.0015;
/** Passes drawing an insert's start toward its cut lengths. */
const RELAX_PASSES = 40;
const dist = (a: V3, b: V3) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

/** A diamond `length` along its slit (its ends its first and third points) and `width` across: a gusset. */
export function diamondOutline(length: number, width: number): [number, number][] {
  return [[0, 0], [length / 2, -width / 2], [length, 0], [length / 2, width / 2]];
}

/** A triangular or curved-base godet `length` along its slit and `baseWidth` across its free base. */
export function godetOutline(length: number, baseWidth: number, curveDepth = 0): [number, number][] {
  const hw = baseWidth / 2;
  if (Math.abs(curveDepth) < 1e-6) return [[0, 0], [length, -hw], [length, 0], [length, hw]];
  return [
    [0, 0],
    [length, -hw],
    [length + curveDepth * 0.75, -hw * 0.5],
    [length + curveDepth, 0],
    [length + curveDepth * 0.75, hw * 0.5],
    [length, hw],
  ];
}

/**
 * Normalize a 3-point triangular outline with no explicit `ends` by inserting
 * the midpoint of its opposite base edge (1->2) so index 0 is the apex and
 * index 2 is the base midpoint along the slit axis.
 */
function normalizeInsert(ins: GarmentInsert): GarmentInsert {
  if (ins.ends || ins.outline.length !== 3) return ins;
  const [p0, p1, p2] = ins.outline;
  return { ...ins, outline: [p0, p1, [(p1[0] + p2[0]) / 2, (p1[1] + p2[1]) / 2], p2] };
}

/** Half an outline's width across its slit. */
const width0 = (ins: GarmentInsert) => { const fr = slitFrame(ins); return ins.outline.reduce((m, q) => Math.max(m, Math.abs(fr.local(q)[1])), 0); };

/** An insert's two ends as outline indices. */
export function insertEnds(ins: GarmentInsert): [number, number] {
  const n = ins.outline.length, ix = (v: number) => ((Math.round(v) % n) + n) % n;
  return ins.ends ? [ix(ins.ends[0]), ix(ins.ends[1])] : [0, Math.floor(n / 2)];
}

/** The inserts a garment is built with, each with what made it (`inserts.N`, or `plan` for the plan's own). */
export function garmentInserts(draft: GarmentDraft, auto: GarmentInsert[] = []): { ins: GarmentInsert; source: string }[] {
  if (draft.inserts === false) return [];
  const own = Array.isArray(draft.inserts) ? draft.inserts : [];
  return [
    ...auto.filter((a) => !own.some((o) => o.name === a.name)).map((ins) => ({ ins, source: 'plan' })),
    ...own.map((ins, i) => ({ ins, source: `inserts.${i}` })),
  ];
}

/** An insert as the shell placed it: its name as built (by side, where one entry made two), and its slit's ends where it was cut (form frame). */
export interface ShellInsert {
  name: string;
  source: string;
  spec: GarmentInsert;
  ends: [number[], number[]];
  /** The way across the slit its outline's +y was laid (form frame): toward the front, else up, so either side's are mirror images. */
  across: number[];
  /** Laid so its face is the outline's back: its piece is cut from the outline mirrored. */
  mirrored: boolean;
  /** The cloth the opening took away: each point where it was (form frame), and where it lay in the outline's frame (along the slit, across). What the insert starts laid on. */
  patch: { at: [number, number]; p: number[] }[];
  /** How large it was opened, over the outline's size: under 1, the outline is larger than its opening and stands out of it. */
  narrowed: number;
}

/** Named runs (a line's segments) chained into ordered point runs. */
function lineRuns(lines: Line[], along: string): { run: number[]; closed: boolean }[] {
  const next = new Map<number, number[]>();
  for (const l of lines) {
    if (!linePicks(l.name, along)) continue;
    for (let k = 1; k < l.path.length; k++) {
      const a = l.path[k - 1], b = l.path[k];
      (next.get(a) ?? next.set(a, []).get(a)!).push(b);
      (next.get(b) ?? next.set(b, []).get(b)!).push(a);
    }
  }
  const seen = new Set<number>(), out: { run: number[]; closed: boolean }[] = [];
  for (const start of [...next.keys()].sort((a, b) => next.get(a)!.length - next.get(b)!.length)) {
    if (seen.has(start)) continue;
    const run = [start];
    seen.add(start);
    for (let cur = start; ;) {
      const n = (next.get(cur) ?? []).find((q) => !seen.has(q));
      if (n === undefined) break;
      seen.add(n); run.push(n); cur = n;
    }
    out.push({ run, closed: run.length > 2 && (next.get(run[run.length - 1]) ?? []).includes(start) });
  }
  return out;
}

/** A polyline by length: where it is `s` along (clamped, or round a closed one). */
function polyline(pts: V3[], closed: boolean) {
  const P = closed ? [...pts, pts[0]] : pts, cum = [0];
  for (let k = 1; k < P.length; k++) cum.push(cum[k - 1] + dist(P[k], P[k - 1]));
  const length = cum[cum.length - 1];
  const at = (s0: number) => {
    // Past an open line's end, on along its last stretch.
    if (!closed && (s0 < 0 || s0 > length) && P.length > 1) {
      const [a, b] = s0 < 0 ? [P[1], P[0]] : [P[P.length - 2], P[P.length - 1]], d = unit(sub(b, a)), past = s0 < 0 ? -s0 : s0 - length;
      return b.map((v, q) => v + d[q] * past);
    }
    const s = closed ? ((s0 % length) + length) % length : Math.max(0, Math.min(length, s0));
    let k = 1;
    while (k < cum.length - 1 && cum[k] < s) k++;
    const u = cum[k] > cum[k - 1] ? (s - cum[k - 1]) / (cum[k] - cum[k - 1]) : 0;
    return P[k - 1].map((v, q) => v + (P[k][q] - v) * u);
  };
  const nearest = (q: V3) => {
    let best = 0, bd = Infinity;
    for (let k = 1; k < P.length; k++) {
      const a = P[k - 1], ab = sub(P[k], a), l2 = dot(ab, ab);
      const u = l2 > 1e-18 ? Math.max(0, Math.min(1, dot(sub(q, a), ab) / l2)) : 0;
      const d = dist(q, a.map((v, c) => v + ab[c] * u));
      if (d < bd) { bd = d; best = cum[k - 1] + u * (cum[k] - cum[k - 1]); }
    }
    return { s: best, d: bd };
  };
  return { length, at, nearest };
}

/** Signed distance from a point to a polygon, negative inside. */
function polygonDistance(q: [number, number], poly: [number, number][]): number {
  let d = Infinity, inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[j], b = poly[i], ab = [b[0] - a[0], b[1] - a[1]], l2 = ab[0] * ab[0] + ab[1] * ab[1];
    const u = l2 > 1e-18 ? Math.max(0, Math.min(1, ((q[0] - a[0]) * ab[0] + (q[1] - a[1]) * ab[1]) / l2)) : 0;
    d = Math.min(d, Math.hypot(q[0] - a[0] - ab[0] * u, q[1] - a[1] - ab[1] * u));
    if ((a[1] > q[1]) !== (b[1] > q[1]) && q[0] < ((b[0] - a[0]) * (q[1] - a[1])) / (b[1] - a[1]) + a[0]) inside = !inside;
  }
  return inside ? -d : d;
}

/** The outline in its slit's frame: x along the slit from its first end, y across (to the left of x). */
function slitFrame(ins: GarmentInsert): { local: (q: [number, number]) => [number, number]; length: number } {
  const [i0, i1] = insertEnds(ins), e0 = ins.outline[i0], e1 = ins.outline[i1];
  const length = Math.hypot(e1[0] - e0[0], e1[1] - e0[1]) || 1e-6;
  const ax = [(e1[0] - e0[0]) / length, (e1[1] - e0[1]) / length], ay = [-ax[1], ax[0]];
  return { length, local: (q) => [(q[0] - e0[0]) * ax[0] + (q[1] - e0[1]) * ax[1], (q[0] - e0[0]) * ay[0] + (q[1] - e0[1]) * ay[1]] };
}

/**
 * Each insert's slit cut and opened in the shell (as modelled, after its
 * seams): the cloth under its outline, laid on the surface about the slit,
 * taken away. Its edge is named for the insert; seams that ran through it
 * end at it. `seams`, `edges` and `marks` are the shell's lines to place by;
 * `carry` is told of every edge a point was let into.
 */
export function cutInserts(points: number[][], tris: number[], seams: Line[], edges: Line[], marks: Line[], list: { ins: GarmentInsert; source: string }[], carry: (split: Map<string, number>) => void, warnings: string[], form?: BodyFormMeasurements): { tris: number[]; seams: Line[]; edges: Line[]; placed: ShellInsert[] } {
  const placed: ShellInsert[] = [];
  for (const { ins: rawIns, source } of list) {
    if (!Array.isArray(rawIns.outline) || rawIns.outline.length < 3) { warnings.push(`inserts '${rawIns.name}': its outline needs 3 points or more; left out.`); continue; }
    const ins = normalizeInsert(rawIns);
    const runs = lineRuns([...seams, ...edges, ...marks], ins.along).filter((r) => r.run.length >= 2);
    if (!runs.length) { warnings.push(`inserts '${ins.name}': no line '${ins.along}' on the garment; left out.`); continue; }
    const boundaryVerts = new Set<number>();
    for (const e of edges) for (const i of e.path) boundaryVerts.add(i);
    const frame = slitFrame(ins), poly = ins.outline.map((q) => frame.local(q));
    const L = frame.length;
    let width = 0;
    for (const [, y] of poly) width = Math.max(width, Math.abs(y));
    const reach = 0.6 * Math.max(L, 2 * width);
    // Which runs it goes on: the nearest to `near`, or each.
    const nearPt = ins.near ? resolveGarmentPoint(ins.near, form) : undefined;
    const lines = runs.map((r) => {
      const ord = orientRun(r.run, r.closed, points);
      return { ...r, ord, line: polyline(ord.map((i) => points[i]), r.closed) };
    });
    const chosen = nearPt ? [lines.reduce((best, l) => (l.line.nearest(nearPt).d < best.line.nearest(nearPt).d ? l : best))] : lines;
    chosen.forEach((ln, ri) => {
      const pl = ln.line;
      let sc = nearPt ? pl.nearest(nearPt).s : Math.max(0, Math.min(1, ins.at ?? 0.5)) * pl.length;
      // Half its length along the line each way: the slit as long along the
      // cloth as the outline between its ends, so its sides meet lips as long
      // as they are. Measured as a chord instead, a gusset across an underarm's
      // corner took up 4 cm of its seam, and the garment rode up 5 cm.
      const h = Math.min(L / 2, ln.closed ? pl.length / 2 : pl.length / 2);
      // At a line's end (asked for there, or an open slit reaching a hem/edge), its end there stays put as it is scaled; else its middle.
      let endSign = 0;
      if (!ln.closed) {
        sc = Math.max(h, Math.min(pl.length - h, sc));
        // Asked for at a line's very end (a godet up from a hem): run on a little past it, so the opening reaches the edge and leaves no sliver of cloth there.
        if (!ins.near && ((ins.at ?? 0.5) >= 1 || (ins.at ?? 0.5) <= 0)) {
          endSign = (ins.at ?? 0.5) >= 1 ? 1 : -1;
          sc += endSign * EDGE_PAST * L;
        } else if (!ins.near) {
          const startOnEdge = boundaryVerts.has(ln.ord[0]);
          const endOnEdge = boundaryVerts.has(ln.ord[ln.ord.length - 1]);
          if (endOnEdge && !startOnEdge && sc + h >= pl.length - 1e-3) { endSign = 1; sc += EDGE_PAST * L; }
          else if (startOnEdge && !endOnEdge && sc - h <= 1e-3) { endSign = -1; sc -= EDGE_PAST * L; }
        }
      }
      const e0 = pl.at(sc - h), e1 = pl.at(sc + h), t = unit(sub(e1, e0)), mid = e0.map((v, c) => (v + e1[c]) / 2);
      // The way the cloth faces about the slit, square to it.
      const nn = [0, 0, 0];
      for (let q = 0; q < tris.length; q += 3) {
        const a = points[tris[q]], b = points[tris[q + 1]], c = points[tris[q + 2]];
        const cen = [0, 1, 2].map((m) => (a[m] + b[m] + c[m]) / 3);
        if (dist(cen, mid) > reach) continue;
        const f = cross(sub(b, a), sub(c, a));
        for (let m = 0; m < 3; m++) nn[m] += f[m];
      }
      const n = unit(nn.map((v, m) => v - dot(nn, t) * t[m])), b0 = cross(n, t);
      // Its +y toward the front (else up): the same rule either side, so a pair is a mirrored pair.
      const toward = Math.abs(b0[1]) > 0.3 ? -b0[1] : b0[2], mirrored = toward < 0, b = mirrored ? b0.map((v) => -v) : b0;
      // The outline laid on the cloth: each point by the slit's point nearest
      // it over the cloth (reached by its edges from the line's own points
      // between the slit's ends, so the side it lies on carries over from
      // there), how far along the slit that is and how far off it the point
      // is. Laid in a plane through the slit instead, a gusset at an underarm
      // took the cloth along the seam and left the hollows either side;
      // flattened round the slit, the cloth there came out torn.
      const ord = orientRun(ln.run, ln.closed, points), ring = ln.closed ? [...ord, ord[0]] : ord, cum = [0];
      for (let q = 1; q < ring.length; q++) cum.push(cum[q - 1] + dist(points[ring[q]], points[ring[q - 1]]));
      const R = 1.6 * Math.max(L, 2 * width);
      const cand = new Set<number>();
      for (const i of tris) if (!cand.has(i) && dist(points[i], mid) < R) cand.add(i);
      const nbr = new Map<number, number[]>();
      for (let q = 0; q < tris.length; q += 3) for (let e = 0; e < 3; e++) {
        const a2 = tris[q + e], b2 = tris[q + ((e + 1) % 3)];
        if (!cand.has(a2) || !cand.has(b2)) continue;
        (nbr.get(a2) ?? nbr.set(a2, []).get(a2)!).push(b2);
      }
      // The slit as a polyline between its ends (half `hk` of the line each
      // way from its middle), by length along it from its first end; and
      // where a point is off it, along it and off it, in the outline's
      // units (over `k`, the opening's scale over the outline's).
      const mid1 = (hk: number) => sc + endSign * (h - hk);
      const wrap = (c: number, hk: number) => (ln.closed ? ((c - (mid1(hk) - hk)) % pl.length + pl.length) % pl.length : c - (mid1(hk) - hk));
      const slitOf = (hk: number) => {
        const sl: { i: number; s: number }[] = [];
        for (let q = 0; q < ord.length; q++) { const off = wrap(cum[q], hk); if (off >= -1e-9 && off <= 2 * hk + 1e-9) sl.push({ i: ord[q], s: off }); }
        sl.sort((a1, b1) => a1.s - b1.s);
        return { sl, pts: [pl.at(mid1(hk) - hk), ...sl.map((q) => points[q.i]), pl.at(mid1(hk) + hk)], ss: [0, ...sl.map((q) => q.s), 2 * hk] };
      };
      const slit = slitOf(h).sl, slitPts = slitOf(h).pts;
      const offSlitAt = (k: number) => {
        const { pts, ss } = slitOf(k * h);
        return (p3: number[]) => {
          let best = { u: 0, d: Infinity };
          for (let q = 1; q < pts.length; q++) {
            const a2 = pts[q - 1], ab = sub(pts[q], a2), l2 = dot(ab, ab);
            const w = l2 > 1e-18 ? Math.max(0, Math.min(1, dot(sub(p3, a2), ab) / l2)) : 0, d = dist(p3, a2.map((v, c) => v + ab[c] * w));
            if (d < best.d) best = { u: (ss[q - 1] + w * (ss[q] - ss[q - 1])) / k, d: d / k };
          }
          return best;
        };
      };
      // The side of the slit each point is on, over the cloth from the slit's own points.
      const side = new Map<number, number>(), across = new Map<number, number[]>(), reached = new Map<number, number>();
      const queue: [number, number][] = [];
      for (let q = 0; q < slit.length; q++) {
        const i = slit[q].i;
        if (!cand.has(i)) continue;
        const bq = cross(n, unit(sub(slitPts[q + 2], slitPts[q])));
        side.set(i, 0); across.set(i, dot(bq, b) < 0 ? bq.map((v) => -v) : bq); reached.set(i, 0); queue.push([0, i]);
      }
      while (queue.length) {
        let bi = 0;
        for (let q = 1; q < queue.length; q++) if (queue[q][0] < queue[bi][0]) bi = q;
        const [d0, i] = queue[bi];
        queue[bi] = queue[queue.length - 1]; queue.pop();
        if (d0 > (reached.get(i) ?? Infinity)) continue;
        for (const j of nbr.get(i) ?? []) {
          const dj = d0 + dist(points[i], points[j]);
          if (dj >= (reached.get(j) ?? Infinity)) continue;
          reached.set(j, dj);
          side.set(j, side.get(i) === 0 ? (dot(sub(points[j], points[i]), across.get(i)!) >= 0 ? 1 : -1) : side.get(i)!);
          if (side.get(i) === 0) across.set(j, across.get(i)!);
          queue.push([dj, j]);
        }
      }
      // Opened to the scale that makes each lip as long over the cloth as the
      // outline's sides sewn to it: at the outline's own, the cloth round an
      // underarm's corner made lips a third longer, the gusset drew them in,
      // and the garment rode up 5 cm. Measured on the opening's outline as it
      // would cut (the zero of `f` across each triangle), a few times; only
      // where the opening is closed round, not run out past an edge.
      const gu = new Map<number, number>(), gv = new Map<number, number>(), fv = new Map<number, number>();
      // And each side as wide again as makes its own lip so (the cloth either side of a seam lies differently: a flared skirt's front and back).
      let k = 1, offSlit = offSlitAt(1);
      const wide = new Map<number, number>([[1, 1], [-1, 1]]);
      const evaluate = () => {
        offSlit = offSlitAt(k);
        for (const i of cand) {
          if (!side.has(i)) { fv.set(i, R); continue; }
          const o = offSlit(points[i]);
          gu.set(i, o.u); gv.set(i, (side.get(i)! || 1) * o.d);
          fv.set(i, k * polygonDistance([o.u, gv.get(i)! / wide.get(side.get(i)! || 1)!], poly));
        }
      };
      evaluate();
      // What its sides sewn to the lips come to (at a line's end, not what lies across that end: a godet's base).
      const across0 = (q: number[]) => (endSign > 0 ? q[0] >= L * (1 - 1e-6) : endSign < 0 ? q[0] <= L * 1e-6 : false);
      const [i0s, i1s] = insertEnds(ins), stretch = (fwd: boolean) => { let len = 0; for (let q = i0s; q !== i1s; q = (q + (fwd ? 1 : -1) + poly.length) % poly.length) { const r2 = poly[(q + (fwd ? 1 : -1) + poly.length) % poly.length]; if (!(across0(r2) && across0(poly[q]))) len += Math.hypot(r2[0] - poly[q][0], r2[1] - poly[q][1]); } return len; };
      const fwdSide = (() => { let y = 0; for (let q = i0s; q !== i1s; q = (q + 1) % poly.length) y += poly[q][1]; return y + poly[i1s][1] >= 0 ? 1 : -1; })();
      const wantSide = new Map<number, number>([[fwdSide, stretch(true)], [-fwdSide, stretch(false)]]), want = stretch(true) + stretch(false);
      for (let it = 0; it < 4; it++) {
        // Closed round, or run out past the line's end it was asked for at: not past any other edge.
        const inside1 = ln.closed || ((endSign < 0 || mid1(k * h) - k * h > 0.01) && (endSign > 0 || mid1(k * h) + k * h < pl.length - 0.01));
        if (!inside1) break;
        let got = 0;
        const gotSide = new Map<number, number>([[1, 0], [-1, 0]]);
        for (let q = 0; q < tris.length; q += 3) {
          const c = [tris[q], tris[q + 1], tris[q + 2]];
          if (!c.every((i) => gu.has(i))) continue;
          const hits: number[][] = [];
          for (let e = 0; e < 3; e++) {
            const a1 = c[e], b1 = c[(e + 1) % 3], fa = fv.get(a1)!, fb = fv.get(b1)!;
            if ((fa < 0) !== (fb < 0)) { const w = fa / (fa - fb); hits.push(points[a1].map((v, m) => v + (points[b1][m] - v) * w)); }
          }
          if (hits.length === 2) { const l1 = dist(hits[0], hits[1]), sd1 = c.reduce((acc, i) => acc + gv.get(i)!, 0) >= 0 ? 1 : -1; got += l1; gotSide.set(sd1, gotSide.get(sd1)! + l1); }
        }
        if (got < 0.5 * want) break;
        const ratio = want / got;
        const sides1 = [1, -1].map((sd1) => (gotSide.get(sd1)! > 0.25 * wantSide.get(sd1)! ? wantSide.get(sd1)! / gotSide.get(sd1)! / ratio : 1));
        if (Math.abs(ratio - 1) < 0.02 && sides1.every((r1) => Math.abs(r1 - 1) < 0.03)) break;
        k = Math.max(0.4, Math.min(1.5, k * ratio));
        [1, -1].forEach((sd1, j1) => wide.set(sd1, Math.max(0.5, Math.min(2, wide.get(sd1)! * sides1[j1]))));
        evaluate();
      }
      // Between points (where a cut crosses an edge): where it is off the slit
      // itself, on the side the nearest point is (taken from the points about
      // it, the cut ran in steps, its lips a third longer than the outline's sides).
      const cell = 0.02, grid = new Map<string, number[]>(), ck = (p: number[]) => p.map((v) => Math.floor(v / cell));
      for (const i of cand) { const k2 = ck(points[i]).join(','); (grid.get(k2) ?? grid.set(k2, []).get(k2)!).push(i); }
      const f = (p: number[]) => {
        const c = ck(p);
        let a2 = -1, da = Infinity;
        for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) for (let l = -1; l <= 1; l++) for (const v of grid.get(`${c[0] + i},${c[1] + j},${c[2] + l}`) ?? []) {
          const d = dist(points[v], p);
          if (d < da) { a2 = v; da = d; }
        }
        if (a2 < 0 || !side.has(a2)) return R;
        const o = offSlit(p);
        return k * polygonDistance([o.u, ((side.get(a2) || 1) * o.d) / wide.get(side.get(a2) || 1)!], poly);
      };
      const near = (p: number[]) => dist(p, mid) < R;
      const locked = new Set<number>();
      for (const l of [...seams, ...edges, ...marks]) for (const i of l.path) locked.add(i);
      const nBefore = points.length;
      const r = splitAlong(points, tris, f, (c) => near(c), locked);
      tris = r.tris;
      carry(r.split);
      const carried = (ls: Line[]) => ls.flatMap((sm) => {
        const [a2, b2] = sm.path, c = r.split.get(a2 < b2 ? `${a2},${b2}` : `${b2},${a2}`);
        return c === undefined ? [sm] : [{ ...sm, path: [a2, c] }, { ...sm, path: [c, b2] }];
      });
      seams = carried(seams); edges = carried(edges); marks.splice(0, marks.length, ...carried(marks));
      // The cloth inside, from the triangle nearest its middle, not across the cut.
      const nP = points.length, key = (a2: number, b2: number) => (a2 < b2 ? a2 * nP + b2 : b2 * nP + a2);
      const cutEdge = new Set(r.edges.map(([a2, b2]) => key(a2, b2)));
      const byEdge = new Map<number, number[]>();
      const valueAt = (i: number) => (i >= nBefore ? 0 : fv.get(i) ?? R);
      const inside = (q: number) => valueAt(tris[3 * q]) + valueAt(tris[3 * q + 1]) + valueAt(tris[3 * q + 2]) < 0;
      for (let q = 0; q < tris.length / 3; q++) for (let e = 0; e < 3; e++) {
        const kk = key(tris[3 * q + e], tris[3 * q + ((e + 1) % 3)]);
        (byEdge.get(kk) ?? byEdge.set(kk, []).get(kk)!).push(q);
      }
      // From the deepest inside.
      let seed = -1, sd = Infinity;
      for (let q = 0; q < tris.length / 3; q++) {
        if (!inside(q)) continue;
        const d = valueAt(tris[3 * q]) + valueAt(tris[3 * q + 1]) + valueAt(tris[3 * q + 2]);
        if (d < sd) { sd = d; seed = q; }
      }
      if (seed < 0) { warnings.push(`inserts '${ins.name}': its outline covers no cloth at '${ins.along}'; left out.`); return; }
      const gone = new Set<number>([seed]), stack = [seed];
      while (stack.length) {
        const q = stack.pop()!;
        for (let e = 0; e < 3; e++) {
          const kk = key(tris[3 * q + e], tris[3 * q + ((e + 1) % 3)]);
          if (cutEdge.has(kk)) continue;
          for (const o of byEdge.get(kk) ?? []) if (!gone.has(o) && inside(o)) { gone.add(o); stack.push(o); }
        }
      }
      // A triangle left with all three corners on the opening's edge (in the
      // point of a V) is in it: left, its sewn piece's triangle there lay on
      // it, through it.
      {
        const edgeOf = new Set<number>();
        for (const q of gone) for (let e = 0; e < 3; e++) edgeOf.add(tris[3 * q + e]);
        for (let more = true; more;) {
          more = false;
          for (let q = 0; q < tris.length / 3; q++) {
            if (gone.has(q) || ![0, 1, 2].every((e) => edgeOf.has(tris[3 * q + e]))) continue;
            if (![0, 1, 2].some((e) => (byEdge.get(key(tris[3 * q + e], tris[3 * q + ((e + 1) % 3)])) ?? []).some((o) => gone.has(o)))) continue;
            gone.add(q); more = true;
          }
        }
      }
      const kept: number[] = [], taken = new Set<number>();
      for (let q = 0; q < tris.length / 3; q++) if (!gone.has(q)) kept.push(tris[3 * q], tris[3 * q + 1], tris[3 * q + 2]); else for (let e = 0; e < 3; e++) taken.add(tris[3 * q + e]);
      const patch = [...taken].filter((i) => gu.has(i)).map((i) => ({ at: [gu.get(i)!, gv.get(i)! / wide.get(side.get(i)! || 1)!] as [number, number], p: points[i].slice() }));
      tris = kept;
      // Named by side where one entry made more than one.
      // Named by side where one entry made more than one, numbered where more than one is on a side.
      const sideOf = (o: typeof ln) => Math.sign(o.line.at(o.line.length / 2)[0]);
      const sameSide = chosen.filter((o) => sideOf(o) === sideOf(ln)), bySide = chosen.some((o) => sideOf(o) !== sideOf(ln));
      const name = chosen.length < 2 ? ins.name : `${ins.name}${bySide ? (sideOf(ln) > 0 ? 'L' : 'R') : ''}${sameSide.length > 1 ? `_${sameSide.indexOf(ln) + 1}` : ''}`;
      void ri;
      // The lines as they are now: a seam through it ends at it, its edge named for it.
      const uses = new Map<number, number>();
      for (let q = 0; q < tris.length; q += 3) for (let e = 0; e < 3; e++) { const kk = key(tris[q + e], tris[q + ((e + 1) % 3)]); uses.set(kk, (uses.get(kk) ?? 0) + 1); }
      const named = new Set<number>();
      const nextEdges: Line[] = [];
      for (const e of edges) { const kk = key(e.path[0], e.path[1]); if (uses.get(kk) === 1) { nextEdges.push(e); named.add(kk); } }
      const nextSeams: Line[] = [];
      for (const sm of seams) {
        const kk = key(sm.path[0], sm.path[1]), u = uses.get(kk) ?? 0;
        if (u === 2) nextSeams.push(sm);
        else if (u === 1 && !named.has(kk)) { nextEdges.push({ name, path: sm.path }); named.add(kk); }
      }
      for (let q = 0; q < tris.length; q += 3) for (let e = 0; e < 3; e++) {
        const a2 = tris[q + e], b2 = tris[q + ((e + 1) % 3)], kk = key(a2, b2);
        // Every edge the opening left (its cut, and any triangle's side it was taken off along).
        if (uses.get(kk) === 1 && !named.has(kk)) { nextEdges.push({ name, path: [a2, b2] }); named.add(kk); }
      }
      seams = nextSeams; edges = nextEdges;
      marks.splice(0, marks.length, ...marks.filter((m) => (uses.get(key(m.path[0], m.path[1])) ?? 0) > 0));
      placed.push({ name, source, spec: ins, ends: [pl.at(mid1(k * h) - k * h), pl.at(mid1(k * h) + k * h)], across: b.slice(), mirrored, patch, narrowed: k });
    });
  }
  return { tris, seams, edges, placed };
}

/**
 * Each insert as a piece: its outline meshed, its two sides between its
 * ends the slit's two lips' own particles (`runsOf` the shell's edges by
 * name, as particles), each side's points spaced as the lip's by length
 * along both; started on the cloth it replaces, drawn to its cut lengths.
 * When `laidOut` is given (`layout: 'pieces'`), each insert is placed flat
 * beside its slit (stood off along the slit's outward normal) and stitched
 * to the host panels' lip particles over `sewTime` instead of sharing them.
 * In world coordinates (`x`, `normalOf` the way the cloth faces out, by particle; `toWorld` the form frame's).
 */
export function insertPieces(placed: ShellInsert[], runsOf: (name: string) => { run: number[]; closed: boolean }[], lineOf: (name: string) => Set<number>, x: number[][], hostTris: number[], normalOf: (p: number) => number[], spacing: number, colour: number[], toWorld: (p: number[]) => number[], warnings: string[], laidOut?: { standOff: number; lipParticles: (lip: number[]) => Map<number, number[]>; hostX?: number[][]; hostTris?: number[] }): AddOnPiece[] {
  const out: AddOnPiece[] = [];
  for (const pi of placed) {
    // Laid face down, cut from its outline mirrored, so it is laid face up.
    const ins = pi.mirrored ? { ...pi.spec, outline: pi.spec.outline.map(([u, v]) => [-u, v] as [number, number]) } : pi.spec;
    const n = ins.outline.length, [i0, i1] = insertEnds(ins);
    const runs = runsOf(pi.name).filter((r) => r.run.length >= 3).sort((a, b) => b.run.length - a.run.length);
    if (!runs.length) { warnings.push(`inserts '${pi.name}': its slit has no edge to sew to; left out.`); continue; }
    const { run, closed } = runs[0];
    const e0 = toWorld(pi.ends[0]), e1 = toWorld(pi.ends[1]);
    // The slit's ends on its opening: where the line it runs along meets it
    // (by nearest alone, a godet's point was taken a point along one lip, and
    // its point folded over there).
    const onLine = lineOf(pi.spec.along), meets = run.map((_, k) => k).filter((k) => onLine.has(run[k]));
    const allK = run.map((_, k) => k);
    const nearestIn = (pool: number[], q: V3) => pool.reduce((best, k) => (dist(x[run[k]], q) < dist(x[run[best]], q) ? k : best), pool[0]);
    const pool = meets.length >= 2 ? meets : allK;
    let k0 = nearestIn(pool, e0), k1 = nearestIn(pool, e1);
    if (k0 === k1 && run.length >= 2) {
      k0 = nearestIn(allK, e0);
      k1 = nearestIn(allK.filter((k) => k !== k0), e1);
    }
    const m = run.length;
    // The lips, each from the slit's first end: round a closed opening to its other end both ways; an open one (run out past an edge) each way from its interior apex.
    let lips: number[][];
    let openAtStart = false;
    if (closed) {
      const fwd: number[] = [], back: number[] = [];
      for (let k = k0; ; k = (k + 1) % m) { fwd.push(run[k]); if (k === k1) break; }
      for (let k = k0; ; k = (k - 1 + m) % m) { back.push(run[k]); if (k === k1) break; }
      lips = [fwd, back];
    } else {
      const d0 = Math.min(k0, m - 1 - k0), d1 = Math.min(k1, m - 1 - k1);
      if (d1 > d0) {
        openAtStart = true;
        lips = [run.slice(0, k1 + 1), run.slice(k1).reverse()];
      } else {
        lips = [run.slice(0, k0 + 1).reverse(), run.slice(k0)];
      }
    }
    lips = lips.filter((l) => l.length >= 2);
    if (lips.length < 2) { warnings.push(`inserts '${pi.name}': its slit has one lip only; left out.`); continue; }
    // Its frame on the garment: along the slit, and across it as it was cut (the other way for an outline mirrored).
    const t = unit(sub(e1, e0)), o = toWorld([0, 0, 0]), a3 = sub(toWorld(pi.across), o);
    const a = pi.mirrored ? a3.map((v) => -v) : a3, bv = unit(a.map((v, c) => v - dot(a, t) * t[c]));
    const side = (l: number[]) => l.reduce((acc, p) => acc + dot(sub(x[p], e0), bv), 0);
    // The outline's two sides between its ends, by edge (`s<k>` from point k), and which lies to the right of the slit.
    const fwdEdges: number[] = [], backEdges: number[] = [];
    for (let k = i0; k !== i1; k = (k + 1) % n) fwdEdges.push(k);
    for (let k = i0; k !== i1; k = (k - 1 + n) % n) backEdges.push((k - 1 + n) % n);
    const frame = slitFrame(ins);
    const ySide = (es: number[]) => es.reduce((acc, k) => acc + frame.local(ins.outline[(k + 1) % n])[1] + frame.local(ins.outline[k])[1], 0);
    const [right, left] = ySide(fwdEdges) < ySide(backEdges) ? [fwdEdges, backEdges] : [backEdges, fwdEdges];
    const [lipR, lipL] = side(lips[0]) < side(lips[1]) ? [lips[0], lips[1]] : [lips[1], lips[0]];
    const patch = pi.patch.map((q) => ({ at: [q.at[0], pi.mirrored ? -q.at[1] : q.at[1]], p: toWorld(q.p) }));
    const placeAt = ([lx, ly]: [number, number]) => {
      const near3 = patch.map((c) => ({ c, d: Math.hypot(c.at[0] - lx, c.at[1] - ly) })).sort((a1, b1) => a1.d - b1.d).slice(0, 3);
      if (!near3.length) return e0.map((v, c) => v + t[c] * lx + bv[c] * ly);
      let w = 0;
      const p = [0, 0, 0];
      // Each by where it is and the way the slit's frame runs from there (past the cloth's edge, a godet's base, laid on beyond it).
      for (const { c, d } of near3) { const wi = 1 / Math.max(1e-4, d); w += wi; for (let k = 0; k < 3; k++) p[k] += wi * (c.p[k] + t[k] * (lx - c.at[0]) + bv[k] * (ly - c.at[1])); }
      return p.map((v) => v / w);
    };
    const segLen = (k: number) => Math.hypot(ins.outline[(k + 1) % n][0] - ins.outline[k][0], ins.outline[(k + 1) % n][1] - ins.outline[k][1]);
    // Its edges that meet the lip, as far along the side as the lip runs (the rest past the cloth's edge stays free), and their point counts by length along both.
    const counts: Record<string, number> = {}, sewnEdges: { edges: number[]; lip: number[] }[] = [];
    const atOpenEnd = (q: [number, number]) => {
      const lx = frame.local(q)[0];
      return openAtStart ? lx <= frame.length * 1e-3 : lx >= frame.length * (1 - 1e-3);
    };
    for (const [es, lip] of [[right, lipR], [left, lipL]] as const) {
      const cum = [0];
      for (let k = 1; k < lip.length; k++) cum.push(cum[k - 1] + dist(x[lip[k]], x[lip[k - 1]]));
      const lipLen = cum[cum.length - 1];
      let use: number[];
      if (closed) {
        use = es.slice();
      } else {
        const walked = openAtStart ? [...es].reverse() : es;
        use = [];
        let acc = 0;
        for (const k of walked) {
          const sl = segLen(k);
          const bothAtEnd = atOpenEnd(ins.outline[k]) && atOpenEnd(ins.outline[(k + 1) % n]);
          if (use.length > 0 && (bothAtEnd || acc + 0.5 * sl > lipLen * 1.05)) break;
          use.push(k);
          acc += sl;
        }
        if (openAtStart) use.reverse();
      }
      // Each edge's share of the lip's points: to the lip's point nearest
      // where its corner was laid (by its share of the length, a gusset's
      // corner fell beside the opening's, and its corner folded over it).
      let at = 0;
      use.forEach((k, j) => {
        const corner = placeAt(frame.local(ins.outline[fwdEdges.includes(k) ? (k + 1) % n : k]));
        let want = lip.length - 1;
        if (j < use.length - 1) { let bd = Infinity; for (let i = at + 1; i < lip.length - 1; i++) { const d = dist(x[lip[i]], corner); if (d < bd) { bd = d; want = i; } } }
        const end = Math.max(at + 1, Math.min(lip.length - 1 - (use.length - 1 - j), want < 0 ? lip.length - 1 : want));
        counts[`s${k}`] = end - at;
        at = end;
      });
      sewnEdges.push({ edges: use, lip });
    }
    const step = Math.max(0.006, Math.min(spacing, [lipR, lipL].reduce((acc, l) => acc + l.slice(1).reduce((s, p, k) => s + dist(x[p], x[l[k]]), 0) / Math.max(1, l.length - 1), 0) / 2));
    const mesh = meshOutline(ins.outline.map((q, k) => ({ id: `s${k}`, pts: [q, ins.outline[(k + 1) % n]] })), step, counts);
    if (!mesh.tris.length) { warnings.push(`inserts '${pi.name}': its outline made no cloth; left out.`); continue; }
    // Each sewn side's points in order from the slit's first end, the lip's particle for each.
    const shared = new Map<number, number>();
    for (const { edges: es, lip } of sewnEdges) {
      const pts: number[] = [];
      for (const k of es) {
        const v = mesh.edgeVerts[`s${k}`];
        // Walked from the slit's first end: an edge of the forward side runs with the outline, the other side's against it.
        const along = fwdEdges.includes(k) ? v : [...v].reverse();
        pts.push(...(pts.length ? along.slice(1) : along));
      }
      pts.forEach((l, j) => { if (j < lip.length && !shared.has(l)) shared.set(l, lip[j]); });
    }
    // An edge across it between two sewn points (near a slit's end, one of
    // each lip) cannot give, and ran outside the opening through the cloth
    // beside it: each split at its middle, a point free to settle there.
    {
      const outlineEdge = new Set<string>();
      for (const v of Object.values(mesh.edgeVerts)) for (let q = 1; q < v.length; q++) outlineEdge.add(v[q - 1] < v[q] ? `${v[q - 1]},${v[q]}` : `${v[q]},${v[q - 1]}`);
      for (let pass = 0; pass < 3; pass++) {
        const mids = new Map<string, number>();
        const midOf = (a2: number, b2: number) => {
          const kk = a2 < b2 ? `${a2},${b2}` : `${b2},${a2}`;
          if (!shared.has(a2) || !shared.has(b2) || outlineEdge.has(kk)) return -1;
          let m2 = mids.get(kk);
          if (m2 === undefined) { m2 = mesh.uv.length; mesh.uv.push([(mesh.uv[a2][0] + mesh.uv[b2][0]) / 2, (mesh.uv[a2][1] + mesh.uv[b2][1]) / 2]); mids.set(kk, m2); }
          return m2;
        };
        const tris2: number[] = [];
        for (let q = 0; q < mesh.tris.length; q += 3) {
          const c = [mesh.tris[q], mesh.tris[q + 1], mesh.tris[q + 2]];
          const e = [0, 1, 2].findIndex((k2) => midOf(c[k2], c[(k2 + 1) % 3]) >= 0);
          if (e < 0) { tris2.push(...c); continue; }
          const a2 = c[e], b2 = c[(e + 1) % 3], o2 = c[(e + 2) % 3], m2 = midOf(a2, b2);
          tris2.push(a2, m2, o2, m2, b2, o2);
        }
        mesh.tris = tris2;
        if (!mids.size) break;
      }
    }
    const nn = [0, 0, 0];
    for (const p of run) { const q = normalOf(p); for (let c = 0; c < 3; c++) nn[c] += q[c]; }
    const out3 = unit(nn);
    const meta = {
      name: pi.name, source: pi.source, sewnLine: pi.name,
      rgba: ins.rgba ?? colour, ...(ins.rgba ? {} : { tint: 1 }), ...(ins.material ? { material: ins.material } : {}),
      ...(ins.pattern ? { pattern: ins.pattern } : {}), ...(ins.materialOverrides ? { materialOverrides: ins.materialOverrides } : {}), ...(ins.grain !== undefined ? { grain: ins.grain } : {}),
      uv: mesh.uv, tris: mesh.tris, outline: ins.outline.flatMap((_, k) => mesh.edgeVerts[`s${k}`].slice(0, -1)),
      tacks: [], strain95: 0,
    };
    if (laidOut) {
      // Laid out as a flat piece: rigid in the slit's frame (t, bv), stood off along the slit's outward normal, and stitched to the panels' lip particles over sewTime.
      const halfL = frame.length / 2;
      const atOff = (off: number) => {
        const mid = e0.map((v, c) => (v + e1[c]) / 2 + out3[c] * off);
        return mesh.uv.map((q) => {
          const [lx, ly] = frame.local(q as [number, number]);
          return mid.map((v, c) => v + t[c] * (lx - halfL) + bv[c] * ly);
        });
      };
      let start = atOff(laidOut.standOff);
      if (laidOut.hostX && laidOut.hostTris?.length) {
        const emptyShared = new Map<number, number>();
        let best = start;
        let bestN = startCrossings(start, mesh.tris, emptyShared, nearTris(laidOut.hostTris, laidOut.hostX, start), laidOut.hostX);
        if (bestN > 0) {
          const s0 = laidOut.standOff;
          for (const off of [s0 + 0.025, s0 + 0.05, s0 + 0.08, s0 + 0.12, -s0, -(s0 + 0.03), -(s0 + 0.06), -(s0 + 0.10), s0 + 0.18]) {
            const cand = atOff(off);
            const nCross = startCrossings(cand, mesh.tris, emptyShared, nearTris(laidOut.hostTris, laidOut.hostX, cand), laidOut.hostX);
            if (nCross < bestN) { bestN = nCross; best = cand; }
            if (bestN === 0) break;
          }
          start = best;
        }
      }
      const lipMap = new Map<number, Set<number>>();
      for (const { lip } of sewnEdges) {
        for (const [g, ps] of laidOut.lipParticles(lip)) {
          const set = lipMap.get(g) ?? lipMap.set(g, new Set()).get(g)!;
          for (const p of ps) set.add(p);
        }
      }
      const stitches: { local: number; particle: number; sew: boolean }[] = [];
      for (const [local, g] of shared) for (const particle of lipMap.get(g) ?? []) stitches.push({ local, particle, sew: true });
      out.push({ ...meta, start, facing: mesh.uv.map(() => out3), stitches });
      continue;
    }
    // Started where the cloth it replaces was: each point at the same place
    // in the outline's frame on the opening's cloth (from the nearest few of
    // it, and of its sewn points, on the lips where the outline puts them).
    for (const [l, p] of shared) patch.push({ at: frame.local(mesh.uv[l] as [number, number]), p: x[p] });
    const start = mesh.uv.map((q) => placeAt(frame.local(q as [number, number])));
    for (const [l, p] of shared) start[l] = x[p].slice();
    // Then drawn toward its cut lengths, its sewn points held: laid from the
    // cloth it replaces, a gusset's corner triangles came out folded over
    // (its cut is not that cloth's shape).
    const links: [number, number, number][] = [], seenL = new Set<string>();
    for (let q = 0; q < mesh.tris.length; q += 3) for (let e = 0; e < 3; e++) {
      const a2 = mesh.tris[q + e], b2 = mesh.tris[q + ((e + 1) % 3)], kk = a2 < b2 ? `${a2},${b2}` : `${b2},${a2}`;
      if (seenL.has(kk)) continue;
      seenL.add(kk);
      links.push([a2, b2, Math.hypot(mesh.uv[a2][0] - mesh.uv[b2][0], mesh.uv[a2][1] - mesh.uv[b2][1])]);
    }
    const relax = (start: number[][]) => {
    for (let it = 0; it < RELAX_PASSES; it++) for (const [a2, b2, l0] of links) {
      const fa = shared.has(a2), fb = shared.has(b2);
      if (fa && fb) continue;
      const d = sub(start[b2], start[a2]), l = Math.hypot(d[0], d[1], d[2]) || 1e-9, k = (l - l0) / l;
      const wa = fa ? 0 : fb ? 1 : 0.5, wb = fb ? 0 : fa ? 1 : 0.5;
      for (let c = 0; c < 3; c++) { start[a2][c] += wa * k * d[c]; start[b2][c] -= wb * k * d[c]; }
    }
    };
    relax(start);
    // Its own points a hair inside the cloth's face, as a piece set in lies
    // under the seam it is sewn into (in its face, its first row met the
    // lip's edges grazing); and wider than its opening, standing out of it,
    // the middle most, so it is drawn to its cut lengths one way, not folded
    // through itself.
    const sewnUv = [...shared.keys()].map((l) => mesh.uv[l]);
    const edgeDist = mesh.uv.map((q) => sewnUv.reduce((m2, r2) => Math.min(m2, Math.hypot(q[0] - r2[0], q[1] - r2[1])), Infinity));
    const deepest = Math.max(1e-9, ...edgeDist), excess = Math.max(0, 1 - pi.narrowed);
    const rise = 0.5 * Math.sqrt(2 * width0(ins) * 2 * width0(ins) * excess);
    // Laid as far in or out as starts it clear of the cloth round it and of
    // itself (the first of a few that does): its middle may stand out the way
    // the cloth about it bends back over it.
    const laid = start.map((q) => q.slice());
    // Or laid flat in the slit's frame and drawn to its cut lengths from there (at a narrow point, the cloth it replaces folds it).
    const flatLaid = mesh.uv.map((q, l) => (shared.has(l) ? x[shared.get(l)!].slice() : (() => { const [lx, ly] = frame.local(q as [number, number]); return e0.map((v, c) => v + t[c] * lx + bv[c] * ly); })()));
    relax(flatLaid);
    const layAt = (inward: number, up: number, from = laid) => {
      const st = from.map((q, l) => { if (shared.has(l)) return q.slice(); const by = -inward + up * Math.sqrt(edgeDist[l] / deepest); return q.map((v, c) => v + out3[c] * by); });
      if (up > 0 || inward !== SET_IN) relax(st);
      return st;
    };
    const hostNear = nearTris(hostTris, x, laid);
    let best: number[][] | null = null, bestN = Infinity;
    for (const [inward, up, fromFlat] of [
      [SET_IN, rise, 0], [2 * SET_IN, rise, 0], [SET_IN, rise + 0.004, 0], [-SET_IN, rise, 0],
      [4 * SET_IN, rise, 0], [SET_IN, rise + 0.01, 0], [SET_IN, -rise, 0], [-SET_IN, -rise, 0],
      [SET_IN, rise, 1], [-SET_IN, rise, 1], [4 * SET_IN, rise, 1], [SET_IN, -rise, 1],
    ]) {
      const st = layAt(inward, up, fromFlat ? flatLaid : laid), nCross = startCrossings(st, mesh.tris, shared, hostNear, x);
      if (nCross < bestN) { bestN = nCross; best = st; }
      if (!nCross) break;
    }
    // If every relaxed candidate still crosses (e.g. a gusset wider than a
    // tight underarm saddle buckles when forced to full cut lengths at t = 0),
    // try a smooth harmonic surface spanning the lips, domed out or in along
    // `out3` without length-relax buckling: XPBD settles it to its cut lengths
    // with self-collision active once the simulation starts.
    if (bestN > 0) {
      const nbrs: number[][] = Array.from({ length: mesh.uv.length }, () => []);
      for (let q = 0; q < mesh.tris.length; q += 3) for (let e = 0; e < 3; e++) {
        const a2 = mesh.tris[q + e], b2 = mesh.tris[q + ((e + 1) % 3)];
        if (!nbrs[a2].includes(b2)) nbrs[a2].push(b2);
        if (!nbrs[b2].includes(a2)) nbrs[b2].push(a2);
      }
      const harm = laid.map((q) => q.slice());
      const nHarm = laid.map((_, l) => (shared.has(l) ? normalOf(shared.get(l)!).slice() : out3.slice()));
      for (let it = 0; it < 60; it++) {
        const next = harm.map((q) => q.slice());
        const nNext = nHarm.map((q) => q.slice());
        for (let l = 0; l < harm.length; l++) {
          if (shared.has(l) || !nbrs[l].length) continue;
          let ax = 0, ay = 0, az = 0, nx = 0, ny = 0, nz = 0;
          for (const nb of nbrs[l]) {
            ax += harm[nb][0]; ay += harm[nb][1]; az += harm[nb][2];
            nx += nHarm[nb][0]; ny += nHarm[nb][1]; nz += nHarm[nb][2];
          }
          const inv = 1 / nbrs[l].length;
          next[l] = [ax * inv, ay * inv, az * inv];
          const nl = Math.hypot(nx, ny, nz) || 1;
          nNext[l] = [nx / nl, ny / nl, nz / nl];
        }
        for (let l = 0; l < harm.length; l++) { harm[l] = next[l]; nHarm[l] = nNext[l]; }
      }
      for (const [base, dome] of [
        [0, 0], [0, 0.004], [0, 0.008], [0, 0.015], [0, 0.025], [0, -0.004], [0, -0.008], [0, -0.015], [0, -0.025],
        [-SET_IN, 0.006], [-SET_IN, -0.006], [SET_IN, 0.006], [SET_IN, -0.006], [-2 * SET_IN, -0.012], [2 * SET_IN, 0.012],
      ]) {
        const st = harm.map((q, l) => {
          if (shared.has(l)) return q.slice();
          const by = base + dome * Math.sqrt(edgeDist[l] / deepest);
          return q.map((v, c) => v + nHarm[l][c] * by);
        });
        const nCross = startCrossings(st, mesh.tris, shared, hostNear, x);
        if (nCross < bestN) { bestN = nCross; best = st; }
        if (!nCross) break;
      }
    }
    // Any left through the cloth or itself (folded at a narrow point) drawn
    // out as the solver untangles cloth (its contours shrunk, its own points
    // only moving), and laid to its cut lengths again between.
    if (bestN && untangleStart(best!, mesh.tris, shared, hostNear, x, relax)) warnings.push(`inserts '${pi.name}': starts through the cloth beside it; it is untangled as the scene starts.`);
    for (let l = 0; l < start.length; l++) start[l] = best![l];
    out.push({ ...meta, start, shared: [...shared].map(([local, particle]) => ({ local, particle })) });
  }
  // Pairs cut alike either side: the one's outline the other's, mirrored names.
  for (const p of out) {
    const other = /L$/.test(p.name) ? `${p.name.slice(0, -1)}R` : /R$/.test(p.name) ? `${p.name.slice(0, -1)}L` : null;
    const q = other ? out.find((o) => o.name === other) : undefined;
    if (q && JSON.stringify(placed.find((s) => s.name === p.name)!.spec.outline) === JSON.stringify(placed.find((s) => s.name === q.name)!.spec.outline)) p.mirror = q.name;
  }
  return out;
}

/** The host's triangles (particle indices) within reach of a set of points. */
function nearTris(hostTris: number[], x: number[][], pts: number[][]): number[] {
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (const p of pts) for (let c = 0; c < 3; c++) { lo[c] = Math.min(lo[c], p[c]); hi[c] = Math.max(hi[c], p[c]); }
  const pad = 0.03, out: number[] = [];
  for (let t = 0; t < hostTris.length; t += 3) {
    const c3 = [0, 1, 2].map((c) => (x[hostTris[t]][c] + x[hostTris[t + 1]][c] + x[hostTris[t + 2]][c]) / 3);
    if (c3.every((v, c) => v > lo[c] - pad && v < hi[c] + pad)) out.push(hostTris[t], hostTris[t + 1], hostTris[t + 2]);
  }
  return out;
}

/** Whether a segment passes through a triangle (not at a shared corner). */
function segHitsTri(p: V3, q: V3, a: V3, b: V3, c: V3): boolean {
  const e1 = sub(b, a), e2 = sub(c, a), d = sub(q, p), h = cross(d, e2), det = dot(e1, h);
  if (Math.abs(det) < 1e-14) return false;
  const inv = 1 / det, sv = sub(p, a), u = dot(sv, h) * inv;
  if (u < 1e-6 || u > 1 - 1e-6) return false;
  const qv = cross(sv, e1), v = dot(d, qv) * inv;
  if (v < 1e-6 || u + v > 1 - 1e-6) return false;
  const t = dot(e2, qv) * inv;
  return t > 1e-6 && t < 1 - 1e-6;
}

/**
 * Edges through triangles at an insert's start: its own edges through its own
 * and the host's triangles near it, and the host's edges through its own. Its
 * points are `-1 - local` (a sewn one, the host particle it is).
 */
function startCrossings(st: number[][], tris: number[], shared: Map<number, number>, hostNear: number[], x: number[][]): number {
  const id = (l: number) => shared.get(l) ?? -1 - l, at = (i: number) => (i >= 0 ? x[i] : st[-1 - i]);
  const own: number[] = tris.map(id), all = [...own, ...hostNear];
  const edgesOf = (ts: number[]) => { const seen = new Set<string>(), out: [number, number][] = []; for (let t = 0; t < ts.length; t += 3) for (let e = 0; e < 3; e++) { const a = ts[t + e], b = ts[t + ((e + 1) % 3)], k = a < b ? `${a},${b}` : `${b},${a}`; if (!seen.has(k)) { seen.add(k); out.push([a, b]); } } return out; };
  let n = 0;
  const test = (es: [number, number][], ts: number[]) => {
    for (const [a, b] of es) for (let t = 0; t < ts.length; t += 3) {
      const c = [ts[t], ts[t + 1], ts[t + 2]];
      if (c.includes(a) || c.includes(b)) continue;
      if (segHitsTri(at(a), at(b), at(c[0]), at(c[1]), at(c[2]))) n++;
    }
  };
  test(edgesOf(own), all);
  test(edgesOf(hostNear), own);
  return n;
}

/** An insert's start untangled where it is through the host's cloth near it or itself: the solver's contour shrinking, the host and its sewn points held. Returns the crossings left. */
function untangleStart(st: number[][], tris: number[], shared: Map<number, number>, hostNear: number[], x: number[][], relax: (s: number[][]) => void): number {
  // Local particles: its own points, then the host's near it.
  const host = new Map<number, number>(), n0 = st.length;
  const idOf = (l: number) => { const p = shared.get(l); if (p === undefined) return l; let h = host.get(p); if (h === undefined) { h = n0 + host.size; host.set(p, h); } return h; };
  const T: number[] = tris.map(idOf);
  for (const p of hostNear) { if (!host.has(p)) host.set(p, n0 + host.size); }
  for (const p of hostNear) T.push(host.get(p)!);
  const n = n0 + host.size, X = new Float64Array(3 * n), w = new Float64Array(n);
  const write = () => { for (let l = 0; l < n0; l++) if (!shared.has(l)) for (let c = 0; c < 3; c++) X[3 * l + c] = st[l][c]; };
  for (const [p, h] of host) for (let c = 0; c < 3; c++) X[3 * h + c] = x[p][c];
  for (let l = 0; l < n0; l++) { w[l] = shared.has(l) ? 0 : 1; if (shared.has(l)) for (let c = 0; c < 3; c++) X[3 * l + c] = x[shared.get(l)!][c]; }
  write();
  const m = untangleMesh(n, Int32Array.from(T), []);
  const dx = new Float64Array(3 * n), count = new Float64Array(n);
  // Local neighbor list on the insert mesh for Laplacian unfolding if edge/contour steps stall on a pinched self-fold.
  const nbrs: number[][] = Array.from({ length: n0 }, () => []);
  for (let q = 0; q < tris.length; q += 3) for (let e = 0; e < 3; e++) {
    const a = tris[q + e], b = tris[q + ((e + 1) % 3)];
    if (!nbrs[a].includes(b)) nbrs[a].push(b);
    if (!nbrs[b].includes(a)) nbrs[b].push(a);
  }
  const smoothFree = (alpha: number) => {
    const next = new Float64Array(3 * n0);
    for (let l = 0; l < n0; l++) {
      if (shared.has(l) || !nbrs[l].length) {
        for (let c = 0; c < 3; c++) next[3 * l + c] = X[3 * l + c];
        continue;
      }
      let ax = 0, ay = 0, az = 0;
      for (const nb of nbrs[l]) {
        const idx = idOf(nb);
        ax += X[3 * idx]; ay += X[3 * idx + 1]; az += X[3 * idx + 2];
      }
      const inv = 1 / nbrs[l].length;
      next[3 * l] = X[3 * l] + alpha * (ax * inv - X[3 * l]);
      next[3 * l + 1] = X[3 * l + 1] + alpha * (ay * inv - X[3 * l + 1]);
      next[3 * l + 2] = X[3 * l + 2] + alpha * (az * inv - X[3 * l + 2]);
    }
    for (let k = 0; k < 3 * n0; k++) X[k] = next[k];
  };
  let crossings = findCrossings(X, m);
  let bestC = crossings.length;
  const bestX = X.slice(0, 3 * n0);
  const keepBest = () => { if (crossings.length < bestC) { bestC = crossings.length; bestX.set(X.subarray(0, 3 * n0), 0); } };
  const modes = [contourStep, regionStep, edgeStep];
  for (let it = 0, mode = 0; it < 200 && crossings.length && mode < modes.length; it++) {
    if (!modes[mode](X, w, m, crossings, 0.001, dx, count)) { mode++; continue; }
    for (let k = 0; k < 3 * n0; k++) X[k] += dx[k];
    if (it < 80 && it % 20 === 19) {
      const prevN = crossings.length;
      const snap = X.slice(0, 3 * n0);
      for (let l = 0; l < n0; l++) if (!shared.has(l)) st[l] = [X[3 * l], X[3 * l + 1], X[3 * l + 2]];
      relax(st); write();
      const after = findCrossings(X, m);
      if (after.length > prevN) { X.set(snap, 0); crossings = findCrossings(X, m); }
      else crossings = after;
    } else {
      crossings = findCrossings(X, m);
    }
    keepBest();
  }
  // If a pinched self-fold resisted contour/region/edge steps, unfold the free
  // interior via harmonic (Laplacian) smoothing so self-folds open out, then
  // clear any remaining host crossings with small steps.
  if (bestC > 0) {
    X.set(bestX, 0);
    for (let s = 0; s < 40; s++) smoothFree(0.5);
    crossings = findCrossings(X, m);
    keepBest();
    for (let it = 0, mode = 0; it < 200 && crossings.length && mode < modes.length; it++) {
      if (!modes[mode](X, w, m, crossings, 0.002, dx, count)) { mode++; continue; }
      for (let k = 0; k < 3 * n0; k++) X[k] += dx[k];
      crossings = findCrossings(X, m);
      keepBest();
    }
  }
  // If a few host-lip crossings remain (e.g. a concave lip notch where a free
  // interior vertex sits barely on the outside of a host triangle), nudge only
  // the free vertices of the crossing triangles along the host normal (trying
  // inward first, then outward) and keep every step that reduces crossings.
  if (bestC > 0) {
    X.set(bestX, 0);
    crossings = findCrossings(X, m);
    for (const sign of [-1, 1]) {
      for (let step = 0; step < 25 && bestC > 0; step++) {
        const move = new Map<number, [number, number, number]>();
        for (const c of crossings) {
          const i0 = T[3 * c.t], i1 = T[3 * c.t + 1], i2 = T[3 * c.t + 2];
          const ax = X[3 * i1] - X[3 * i0], ay = X[3 * i1 + 1] - X[3 * i0 + 1], az = X[3 * i1 + 2] - X[3 * i0 + 2];
          const bx = X[3 * i2] - X[3 * i0], by = X[3 * i2 + 1] - X[3 * i0 + 1], bz = X[3 * i2 + 2] - X[3 * i0 + 2];
          let nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
          const nl = Math.hypot(nx, ny, nz);
          if (nl < 1e-12) continue;
          nx = (sign * nx) / nl; ny = (sign * ny) / nl; nz = (sign * nz) / nl;
          for (const q of [c.a, c.b, i0, i1, i2]) {
            if (q >= n0 || shared.has(q)) continue;
            const cur = move.get(q) ?? [0, 0, 0];
            cur[0] += nx; cur[1] += ny; cur[2] += nz;
            move.set(q, cur);
          }
        }
        if (!move.size) break;
        // Include 1-ring free neighbors at half weight so the local patch shifts
        // smoothly across the host sheet instead of creasing against its neighbors.
        const stepVec = new Map<number, [number, number, number]>();
        for (const [q, d] of move) {
          const dl = Math.hypot(d[0], d[1], d[2]) || 1;
          stepVec.set(q, [(d[0] / dl) * 0.002, (d[1] / dl) * 0.002, (d[2] / dl) * 0.002]);
        }
        for (const [q, v] of [...stepVec]) {
          for (const nb of nbrs[q]) {
            if (nb >= n0 || shared.has(nb) || stepVec.has(nb)) continue;
            stepVec.set(nb, [v[0] * 0.5, v[1] * 0.5, v[2] * 0.5]);
          }
        }
        for (const [q, v] of stepVec) {
          X[3 * q] += v[0]; X[3 * q + 1] += v[1]; X[3 * q + 2] += v[2];
        }
        crossings = findCrossings(X, m);
        keepBest();
      }
      if (bestC === 0) break;
      X.set(bestX, 0);
      crossings = findCrossings(X, m);
    }
  }
  X.set(bestX, 0);
  for (let l = 0; l < n0; l++) if (!shared.has(l)) st[l] = [X[3 * l], X[3 * l + 1], X[3 * l + 2]];
  return bestC;
}

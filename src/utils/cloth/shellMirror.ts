/**
 * A garment the same either side of the body's middle (x = 0), cut the same
 * either side: its shell rebuilt from its left half (+x) and that half's
 * mirror image, so the two halves are one mesh and its reflection, point for
 * point, and the left and right pieces flatten to mirror images.
 *
 * Meshed whole, the two halves of a shell came out triangulated differently
 * (coarsening collapses edges in index order) and flattened differently: a
 * t-shirt's sleeves 4 mm apart flat. Whether the garment is symmetric is
 * read off the shell as built, not off its kind or its settings: the
 * mirrored shell must lie on the shell as built (surface, every seam, edge
 * and mark by name, every panel by area), within a fraction of its
 * triangles' size, both ways. A sleeve longer one side, a seam or a curve
 * on one side only, a sculpted shoulder, a posed form: each moves something
 * past that, and the shell is kept as built.
 */

import { pointTriangleDist2 } from '../meshQuery';
import { splitAlong, splitPanels } from './garmentSurface';
import type { GarmentShell } from './garmentShell';

/** A point this near the middle, over the mean edge, may be moved onto it: splitAlong takes a point on a seam or edge up to a quarter of an edge off it as on it, unmoved (it slides along its line, which crosses the middle square on). */
const AXIS_EPS = 0.3;
/**
 * How far the mirrored shell may lie from the shell as built, over the edges
 * round each point (and at least, metres): meshed apart, the two halves
 * differ by up to an edge where seams meet an edge (an armpit, a crotch).
 * This finds cloth or a line one side only; how it is drafted, to the
 * millimetre, garmentShell checks before.
 */
const SURFACE_TOL = 1.5, SURFACE_MIN = 1e-3;
/** And each seam, edge and mark from the other's of its name, over the edges round it; and over most of its length (a line moved). */
const LINE_TOL = 2, LINE_MIN = 1e-3, LINE_MEDIAN = 0.15;
/** And each panel's area from its own. */
const AREA_TOL = 0.02;

type Line = { name: string; path: number[]; open?: boolean };
type Kind = 'seam' | 'edge' | 'mark';

/** The other side's name of a part: armL and armR, webL and webR. */
const otherPart = (s: string) => (/L$/.test(s) ? `${s.slice(0, -1)}R` : /R$/.test(s) ? `${s.slice(0, -1)}L` : s);

/** Triangles (or segments) bucketed by cell, for nearest-within-a-radius queries. */
class Buckets {
  private cells = new Map<number, number[]>();
  /** A cell's key: cells that hash alike share a bucket, which only adds candidates. */
  private static key = (i: number, j: number, l: number) => ((i * 73856093) ^ (j * 19349663) ^ (l * 83492791)) | 0;
  private invCell: number;
  private seen: Int32Array;
  private stamp = 0;
  constructor(cell: number, boxes: (k: number) => [number[], number[]], n: number) {
    this.invCell = 1 / cell;
    this.seen = new Int32Array(n);
    for (let k = 0; k < n; k++) {
      const [lo, hi] = boxes(k);
      const a0 = Math.floor(lo[0] * this.invCell), a1 = Math.floor(lo[1] * this.invCell), a2 = Math.floor(lo[2] * this.invCell);
      const b0 = Math.floor(hi[0] * this.invCell), b1 = Math.floor(hi[1] * this.invCell), b2 = Math.floor(hi[2] * this.invCell);
      for (let i = a0; i <= b0; i++) for (let j = a1; j <= b1; j++) for (let l = a2; l <= b2; l++) {
        const key = Buckets.key(i, j, l);
        let list = this.cells.get(key);
        if (!list) { list = []; this.cells.set(key, list); }
        list.push(k);
      }
    }
  }
  /** Each item in the cells round q (within one cell of it). */
  near(q: number[], visit: (k: number) => void) {
    const inv = this.invCell;
    const c0 = Math.floor(q[0] * inv), c1 = Math.floor(q[1] * inv), c2 = Math.floor(q[2] * inv);
    let st = ++this.stamp;
    if (st === 0x7fffffff) { this.seen.fill(0); st = this.stamp = 1; }
    const seen = this.seen, cells = this.cells;
    for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) for (let l = -1; l <= 1; l++) {
      const list = cells.get(Buckets.key(c0 + i, c1 + j, c2 + l));
      if (!list) continue;
      for (let m = 0; m < list.length; m++) {
        const k = list[m];
        if (seen[k] !== st) { seen[k] = st; visit(k); }
      }
    }
  }
}

function triIndex(points: number[][], tris: number[], cell: number) {
  const corners = new Float64Array(tris.length * 3);
  for (let k = 0; k < tris.length; k++) for (let c = 0; c < 3; c++) corners[3 * k + c] = points[tris[k]][c];
  const box = (t: number): [number[], number[]] => {
    const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    for (let q = 0; q < 3; q++) for (let c = 0; c < 3; c++) { const v = corners[9 * t + 3 * q + c]; lo[c] = Math.min(lo[c], v); hi[c] = Math.max(hi[c], v); }
    return [lo, hi];
  };
  const b = new Buckets(cell, box, tris.length / 3);
  /** The nearest triangle to q within about a cell, and how far: Infinity past that. */
  return (q: number[]) => {
    let best = -1, bd = Infinity;
    b.near(q, (t) => { const d = pointTriangleDist2(q[0], q[1], q[2], corners, 9 * t); if (d < bd) { bd = d; best = t; } });
    return { t: best, d: Math.sqrt(bd) };
  };
}

/** Each point's mean edge. */
function edgeSizes(points: number[][], tris: number[]) {
  const sum = new Float64Array(points.length), count = new Float64Array(points.length);
  for (let t = 0; t < tris.length; t += 3) for (let e = 0; e < 3; e++) {
    const a = tris[t + e], b = tris[t + ((e + 1) % 3)], l = Math.hypot(points[a][0] - points[b][0], points[a][1] - points[b][1], points[a][2] - points[b][2]);
    sum[a] += l; sum[b] += l; count[a]++; count[b]++;
  }
  return Array.from(sum, (v, i) => (count[i] ? v / count[i] : 0));
}

function segIndex(points: number[][], lines: Line[], cell: number) {
  const b = new Buckets(cell, (k) => {
    const [p, q] = [points[lines[k].path[0]], points[lines[k].path[1]]];
    return [[0, 1, 2].map((c) => Math.min(p[c], q[c])), [0, 1, 2].map((c) => Math.max(p[c], q[c]))];
  }, lines.length);
  /** The nearest segment to x within about a cell that `ok` takes, and how far. */
  return (x: number[], ok: (k: number) => boolean = () => true) => {
    let best = -1, bd = Infinity;
    b.near(x, (k) => {
      if (!ok(k)) return;
      const p = points[lines[k].path[0]], q = points[lines[k].path[1]];
      const d = [q[0] - p[0], q[1] - p[1], q[2] - p[2]], l2 = d[0] * d[0] + d[1] * d[1] + d[2] * d[2];
      const u = l2 > 0 ? Math.max(0, Math.min(1, ((x[0] - p[0]) * d[0] + (x[1] - p[1]) * d[1] + (x[2] - p[2]) * d[2]) / l2)) : 0;
      const e = Math.hypot(p[0] + u * d[0] - x[0], p[1] + u * d[1] - x[1], p[2] + u * d[2] - x[2]);
      if (e < bd) { bd = e; best = k; }
    });
    return { k: best, d: bd };
  };
}

const lineKinds = (s: GarmentShell): [Kind, Line[]][] => [['seam', s.seams], ['edge', s.edges], ['mark', s.marks ?? []]];
/** Lines of a kind that may stand for each other: a seam only for a seam open as it is. */
const sameKind = (a: Line, b: Line) => !!a.open === !!b.open;
const mid = (points: number[][], path: number[]) => [0, 1, 2].map((c) => (points[path[0]][c] + points[path[path.length - 1]][c]) / 2);

/** How far the mirrored shell lies from the shell as built, by what it checks: a report for tests and tuning. */
export interface MirrorReport {
  /** Why it was kept as built, if it was. */
  kept?: string;
  /** Furthest either surface lies from the other, over the edges there. */
  surface: number;
  /** Furthest a line lies from the other's line of its name, over the edges there. */
  lines: number;
  /** The most any line's median lies from it, the same way. */
  lineMedian: number;
  /** Most a panel's area changed, as a fraction. */
  area: number;
  /** Mean edge of the shell, metres. */
  edge: number;
}

/** The shell rebuilt from its +x half and that half's mirror image, if that is the shell as built; else the shell as built. */
export function mirrorShell(shell: GarmentShell): { shell: GarmentShell; report: MirrorReport } {
  const report: MirrorReport = { surface: 0, lines: 0, lineMedian: 0, area: 0, edge: 0 };
  const keep = (why: string) => ({ shell, report: { ...report, kept: why } });
  const P0 = shell.points, T0 = shell.tris, nT0 = T0.length / 3;
  if (nT0 < 2) return keep('empty');
  let edgeSum = 0;
  for (let t = 0; t < T0.length; t += 3) for (let e = 0; e < 3; e++) { const a = P0[T0[t + e]], b = P0[T0[t + ((e + 1) % 3)]]; edgeSum += Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]); }
  const edge = edgeSum / T0.length;
  report.edge = edge;

  // ---- Cut along the middle, through every triangle across it.
  const pts = P0.map((p) => p.slice()), cut0 = shell.cut ?? P0;
  const lines = lineKinds(shell).map(([kind, list]) => [kind, list.map((l) => ({ ...l, path: l.path.slice() }))] as [Kind, Line[]]);
  const locked = new Set<number>();
  for (const [, list] of lines) for (const l of list) for (const i of l.path) locked.add(i);
  // Nor a point beside two on the middle: moved onto it, their triangle lay on the middle (a crotch, a point 3 mm off its centre seam).
  for (let t = 0; t < T0.length; t += 3) {
    const on = [0, 1, 2].filter((q) => Math.abs(P0[T0[t + q]][0]) < 1e-9);
    if (on.length === 2) locked.add(T0[t + [0, 1, 2].find((q) => !on.includes(q))!]);
  }
  const split = splitAlong(pts, T0.slice(), (p) => p[0], () => true, locked);
  const n = pts.length;
  // What each point carries, for those the cut let in or moved: as far along its edge as it was let in.
  const cut = cut0.map((p, i) => p.map((v, c) => v + pts[i][c] - P0[i][c]));
  const part = shell.part?.slice(), hang = shell.hang?.slice(), girth = shell.girth?.slice();
  for (const [key, id] of split.split) {
    const [a, b] = key.split(',').map(Number);
    const d = [0, 1, 2].map((c) => pts[b][c] - pts[a][c]), l2 = d[0] ** 2 + d[1] ** 2 + d[2] ** 2;
    const u = l2 > 0 ? Math.max(0, Math.min(1, [0, 1, 2].reduce((s, c) => s + (pts[id][c] - pts[a][c]) * d[c], 0) / l2)) : 0;
    cut[id] = [0, 1, 2].map((c) => cut[a][c] + u * (cut[b][c] - cut[a][c]));
    if (part) part[id] = part[u < 0.5 ? a : b];
    if (hang) hang[id] = hang[a] + u * (hang[b] - hang[a]);
    if (girth) girth[id] = girth[a] + u * (girth[b] - girth[a]);
  }
  for (const [, list] of lines) {
    const carried = list.flatMap((l) => {
      const [a, b] = l.path, c = split.split.get(a < b ? `${a},${b}` : `${b},${a}`);
      return c === undefined ? [l] : [{ ...l, path: [a, c] }, { ...l, path: [c, b] }];
    });
    list.splice(0, list.length, ...carried);
  }

  // ---- The +x half: triangles by their middles; the points it shares with the other half are on the middle.
  const tris = split.tris, nT = tris.length / 3;
  const side = new Int8Array(nT);
  for (let t = 0; t < nT; t++) {
    const x = [0, 1, 2].map((q) => pts[tris[3 * t + q]][0]);
    // Lying on the middle, it is its own mirror image turned over: no half
    // has it (garmentShell divides any it would make). Put on the -x side by
    // the sign of its corners' rounding, the lines along it were lost.
    if (x.every((v) => Math.abs(v) < 1e-9)) return keep('a triangle lies on the middle');
    side[t] = x[0] + x[1] + x[2] > 0 ? 1 : -1;
  }
  const inHalf = new Uint8Array(n), inOther = new Uint8Array(n);
  for (let t = 0; t < nT; t++) for (let q = 0; q < 3; q++) (side[t] > 0 ? inHalf : inOther)[tris[3 * t + q]] = 1;
  const onAxis = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (!inHalf[i]) continue;
    if (inOther[i] || Math.abs(pts[i][0]) < 1e-9) {
      if (Math.abs(pts[i][0]) > AXIS_EPS * edge || Math.abs(cut[i][0]) > AXIS_EPS * edge) return keep('a point on the middle is off it');
      onAxis[i] = 1;
    } else if (pts[i][0] < 0) return keep('the half reaches across the middle');
  }

  // ---- The half and its mirror image: each half point, then the mirror of each off the middle.
  const idx = new Int32Array(n).fill(-1), twin = new Int32Array(n).fill(-1);
  const points: number[][] = [], cutOut: number[][] = [], src: number[] = [], flip: boolean[] = [];
  const add = (i: number, mirrored: boolean) => {
    const p = pts[i], c = cut[i];
    points.push(mirrored ? [-p[0], p[1], p[2]] : onAxis[i] ? [0, p[1], p[2]] : p.slice());
    cutOut.push(mirrored ? [-c[0], c[1], c[2]] : onAxis[i] ? [0, c[1], c[2]] : c.slice());
    src.push(i); flip.push(mirrored);
    return points.length - 1;
  };
  for (let i = 0; i < n; i++) if (inHalf[i]) idx[i] = add(i, false);
  for (let i = 0; i < n; i++) if (inHalf[i]) twin[i] = onAxis[i] ? idx[i] : add(i, true);
  const mirror = new Array<number>(points.length);
  for (let i = 0; i < n; i++) if (inHalf[i]) { mirror[idx[i]] = twin[i]; mirror[twin[i]] = idx[i]; }
  const outTris: number[] = [], mirTris: number[] = [];
  for (let t = 0; t < nT; t++) {
    if (side[t] < 0) continue;
    const [a, b, c] = [tris[3 * t], tris[3 * t + 1], tris[3 * t + 2]];
    outTris.push(idx[a], idx[b], idx[c]);
    // Wound the other way round, so it still faces out.
    mirTris.push(twin[a], twin[c], twin[b]);
  }
  const nHalf = outTris.length / 3;
  outTris.push(...mirTris);

  // ---- Its lines: the half's, and their mirror images named as the shell as
  // built names what lies there, by the most of each line (where lines meet,
  // a segment's nearest is often the other line).
  const cell = Math.max(2 * edge, 0.01);
  const origLines = lineKinds(shell);
  const out = new Map<Kind, Line[]>();
  for (const [kind, list] of lines) {
    const orig = origLines.find(([k]) => k === kind)![1];
    const near = segIndex(P0, orig, cell);
    const kept: Line[] = [], mirrored: Line[] = [];
    const votes = new Map<string, Map<string, number>>();
    for (const l of list) {
      if (!l.path.every((i) => inHalf[i])) continue;
      kept.push({ ...l, path: l.path.map((i) => idx[i]) });
      if (l.path.every((i) => onAxis[i])) continue;
      const path = l.path.map((i) => twin[i]);
      const hit = near(mid(points, path), (k) => sameKind(orig[k], l));
      const v = votes.get(l.name) ?? votes.set(l.name, new Map()).get(l.name)!;
      if (hit.k >= 0) v.set(orig[hit.k].name, (v.get(orig[hit.k].name) ?? 0) + 1);
      mirrored.push({ ...l, path: [path[1], path[0]] });
    }
    const nameOf = new Map([...votes].map(([n, v]) => [n, [...v].sort((a, b) => b[1] - a[1])[0]?.[0] ?? n]));
    out.set(kind, [...kept, ...mirrored.map((l) => ({ ...l, name: nameOf.get(l.name) ?? l.name }))]);
  }
  const seams = out.get('seam')!, edges = out.get('edge')!, marks = out.get('mark')!;

  // ---- Its panels, apart at its seams, each named as the one it lies on in the shell as built.
  const comps = splitPanels(points.length, outTris, seams.map((s) => s.path));
  const nearTri = triIndex(P0, T0, cell);
  const triPanel = new Int32Array(nT0).fill(-1);
  shell.panels.forEach((p, k) => p.tris.forEach((t) => { triPanel[t] = k; }));
  const compOf = new Int32Array(outTris.length / 3);
  comps.forEach((c, k) => c.forEach((t) => { compOf[t] = k; }));
  const panelComp = new Array<number>(shell.panels.length).fill(-1);
  const centroid = (list: number[][], tr: number[], t: number) => [0, 1, 2].map((c) => (list[tr[3 * t]][c] + list[tr[3 * t + 1]][c] + list[tr[3 * t + 2]][c]) / 3);
  for (let k = 0; k < comps.length; k++) {
    const votes = new Map<number, number>();
    const c = comps[k], step = Math.max(1, Math.floor(c.length / 60));
    for (let i = 0; i < c.length; i += step) { const hit = nearTri(centroid(points, outTris, c[i])); const pn = hit.t >= 0 ? triPanel[hit.t] : -1; votes.set(pn, (votes.get(pn) ?? 0) + 1); }
    const best = [...votes].sort((a, b) => b[1] - a[1])[0][0];
    if (best < 0 || panelComp[best] >= 0) return keep('its panels do not match the shell as built');
    panelComp[best] = k;
  }
  if (panelComp.some((k) => k < 0)) return keep('a panel of the shell as built has none');
  const triArea = (list: number[][], tr: number[], t: number) => {
    const [a, b, c] = [0, 1, 2].map((q) => list[tr[3 * t + q]]);
    const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    return Math.hypot(u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]) / 2;
  };
  const panels = shell.panels.map((p, k) => {
    const c = comps[panelComp[k]];
    const a0 = p.tris.reduce((s, t) => s + triArea(P0, T0, t), 0), a1 = c.reduce((s, t) => s + triArea(points, outTris, t), 0);
    report.area = Math.max(report.area, Math.abs(a1 / Math.max(1e-12, a0) - 1));
    // Up a mirrored panel as up its mirror image; one across the middle, as built.
    const mirrorOnly = c.every((t) => t >= nHalf), halfOnly = c.every((t) => t < nHalf);
    let upAxis = p.upAxis, tris = c;
    if (mirrorOnly) {
      const twinComp = compOf[c[0] - nHalf], twinPanel = panelComp.indexOf(twinComp), u = shell.panels[twinPanel]?.upAxis;
      upAxis = u ? [-u[0], u[1], u[2]] : p.upAxis;
      // Its triangles in its mirror image's order, as each other's pieces are.
      const twin = comps[twinComp];
      if (twin.length === c.length && twin.every((t) => t < nHalf)) tris = twin.map((t) => t + nHalf);
    } else if (!halfOnly && !c.some((t) => t < nHalf && compOf[t + nHalf] === panelComp[k])) return null;
    return { ...p, tris, ...(upAxis ? { upAxis } : {}) };
  });
  if (panels.some((p) => !p)) return keep('a panel across the middle is not its own mirror image');
  if (report.area > AREA_TOL) return keep('a panel is not the same size');

  // ---- The mirrored shell on the shell as built, and the shell as built on it, surface and lines,
  // each point against the size of the triangles round it: meshed apart, two
  // halves differ by up to half an edge where seams meet (an armpit, a crotch).
  const nearOut = triIndex(points, outTris, cell);
  const size0 = edgeSizes(P0, T0), size1 = edgeSizes(points, outTris);
  const over = (d: number, size: number, tol: number, min: number) => d / Math.max(min / tol, size);
  for (let i = 0; i < P0.length; i++) report.surface = Math.max(report.surface, over(nearOut(P0[i]).d, size0[i], SURFACE_TOL, SURFACE_MIN));
  for (let i = 0; i < points.length; i++) report.surface = Math.max(report.surface, over(nearTri(points[i]).d, size1[i], SURFACE_TOL, SURFACE_MIN));
  if (report.surface > SURFACE_TOL) return keep('the surface is not the same either side');
  for (const [kind, orig] of origLines) {
    const now = out.get(kind)!;
    const nearNow = segIndex(points, now, cell), nearOrig = segIndex(P0, orig, cell);
    const byName = new Map<string, number[]>();
    const measure = (P: number[][], size: number[], l: Line, near: typeof nearNow, other: Line[]) => {
      const d = over(near(mid(P, l.path), (k) => other[k].name === l.name && sameKind(other[k], l)).d, (size[l.path[0]] + size[l.path[1]]) / 2, LINE_TOL, LINE_MIN);
      report.lines = Math.max(report.lines, d);
      (byName.get(l.name) ?? byName.set(l.name, []).get(l.name)!).push(d);
    };
    for (const l of orig) measure(P0, size0, l, nearNow, now);
    for (const l of now) measure(points, size1, l, nearOrig, orig);
    // Most of a line far off is a line moved, however its ends were meshed.
    for (const ds of byName.values()) { ds.sort((x, y) => x - y); report.lineMedian = Math.max(report.lineMedian, ds[Math.floor(ds.length / 2)]); }
  }
  if (report.lines > LINE_TOL || report.lineMedian > LINE_MEDIAN) return keep('its lines are not the same either side');

  const pick = <T>(list: T[] | undefined, f: (v: T, mirrored: boolean) => T) => list && src.map((i, k) => f(list[i], flip[k]));
  const built: GarmentShell = {
    ...shell,
    points,
    cut: cutOut,
    tris: outTris,
    seams,
    edges,
    ...(marks.length || shell.marks ? { marks } : {}),
    panels: panels as GarmentShell['panels'],
    mirror,
  };
  if (part) built.part = pick(part, (v, m) => (m ? otherPart(v) : v));
  if (hang) built.hang = pick(hang, (v) => v);
  if (girth) built.girth = pick(girth, (v) => v);
  // An elbow's ease (garmentShell's lengthen) by point, mirrored with it; a
  // point the cut let in (on the middle) has none.
  if (shell.lengthen) {
    const L = shell.lengthen, n0 = P0.length;
    built.lengthen = {
      reach: L.reach.map((set) => src.map((i, k) => (i >= n0 || set[i] === cut0[i] ? cutOut[k] : flip[k] ? [-set[i][0], set[i][1], set[i][2]] : set[i].slice()))),
      dir: src.map((i, k) => (i >= n0 ? [0, 0, 1] : flip[k] ? [-L.dir[i][0], L.dir[i][1], L.dir[i][2]] : L.dir[i].slice())),
      seam: L.seam,
      ...(L.matched ? { matched: src.map((i) => (i < n0 ? L.matched![i] : NaN)) } : {}),
    };
  }
  if (!shell.cut) delete built.cut;
  return { shell: built, report };
}

/** Each panel's mirror image among the shell's panels (itself, for one across the middle), where the shell is mirrored; else undefined. */
export function mirrorPanels(shell: Pick<GarmentShell, 'tris' | 'panels' | 'mirror'>): number[] | undefined {
  const m = shell.mirror;
  if (!m) return undefined;
  const key = (a: number, b: number, c: number) => { const r = [a, b, c], k = r.indexOf(Math.min(a, b, c)); return `${r[k]},${r[(k + 1) % 3]},${r[(k + 2) % 3]}`; };
  const panelOf = new Map<string, number>();
  shell.panels.forEach((p, k) => p.tris.forEach((t) => panelOf.set(key(shell.tris[3 * t], shell.tris[3 * t + 1], shell.tris[3 * t + 2]), k)));
  const mates = shell.panels.map((p) => {
    const t = p.tris[0];
    return t === undefined ? -1 : panelOf.get(key(m[shell.tris[3 * t]], m[shell.tris[3 * t + 2]], m[shell.tris[3 * t + 1]])) ?? -1;
  });
  return mates.every((j, k) => j >= 0 && mates[j] === k) ? mates : undefined;
}

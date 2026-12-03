/**
 * What is sewn onto a garment once its panels are cut: patch pockets and belt
 * loops, placed on a panel as a pattern marks them (in the panel's own flat
 * coordinates, so anywhere on any panel: a chest, a trouser leg, a sleeve),
 * and a belt round it along one of its lines or at a height. Each is cloth of
 * its own, meshed flat, its points tacked to the garment's triangles under
 * them: sewn edges held there, the rest free to lift off but not to slide.
 * Tacks pull both ways, so a belt drawn tight takes the garment in.
 */

import type { ClothMaterial, ClothPatternPrint, FabricName, GarmentBelt, GarmentPocket, GarmentTrim } from '../../types/cloth';
import { meshOutline } from './clothMesh';
import { contourStep, edgeStep, findCrossings, regionStep, untangleMesh } from './clothUntangle';

/** A panel of the garment as the add-ons see it: flat, by particle. */
export interface HostPanel {
  name: string;
  uv: number[][];
  /** Triangles, local. */
  tris: number[];
  /** Local point to particle. */
  particles: number[];
  /** Outward unit normal at a local point. */
  normal: (local: number) => number[];
}

export interface AddOnTack {
  /** Local point of the add-on. */
  local: number;
  /** The garment triangle under it, by particle, wound so its normal faces out; where on it. */
  tri: [number, number, number];
  bary: [number, number, number];
  /** Off the triangle along its normal, metres. */
  offset: number;
  /** Free to lift further off (held from sliding, and from sinking under `offset`). */
  lift: boolean;
  /**
   * On an add-on made before this one (by name), not on the garment: `tri`
   * is then that piece's local points (a belt over a pocket rests on the
   * pocket, and draws it in with the cloth under it).
   */
  onPiece?: string;
}

export interface AddOnPiece {
  name: string;
  rgba: number[];
  /** Its colour is the garment's times this, and follows it (a pocket a shade darker); unset, its own. */
  tint?: number;
  material?: FabricName;
  uv: number[][];
  tris: number[];
  outline: number[];
  /** Interior cutout holes, each a closed loop of local vertex indices. */
  holes?: number[][];
  /** Where each point starts, as the garment's particles are given. */
  start: number[][];
  tacks: AddOnTack[];
  /** Relaxed length over the length it starts at: a belt drawn in. */
  shrink?: number;
  /** Points sewn to a garment particle where they start (a button stand's edge to its front's). */
  stitches?: { local: number; particle: number; /** Closed over the sew time from where they start, not at once. */ sew?: boolean }[];
  trims?: { trim: GarmentTrim; local: number }[];
  /** Its fabric's properties changed from its material's. */
  materialOverrides?: Partial<ClothMaterial>;
  /** Starts lifted off the garment, to fall onto it before it is first drawn. */
  drop?: boolean;
  /** Printed on it, its own print (not the garment's). */
  pattern?: ClothPatternPrint;
  /** Its points sewn to another piece's (by name, its point `at`) over the sew time: pieces sewn together. */
  joinTo?: { local: number; piece: string; at: number }[];
  /** Its own points sewn together over the sew time (a fold sewn shut). */
  selfStitches?: [number, number][];
  /**
   * Points that are particles already, not new ones: a garment particle
   * (`particle`), or point `at` of an add-on made before this one (`piece`).
   * The cloth runs on through them, folded there as it starts (a lapel off
   * its front's roll line, a collar off the neckline).
   */
  shared?: { local: number; particle?: number; piece?: string; at?: number }[];
  /** Bends rest as it starts, not flat: pressed, or interfaced (a collar's roll, a lapel turned back). */
  pressed?: boolean;
  /** Its rest shape where not flat (GarmentAttachment.bend): a point per uv, metres, in its own frame. */
  rest3?: number[][];
  /** Outward unit normal at each local point when known by the builder (e.g. an attached brim, ruffle or hood). */
  facing?: number[][];
  /**
   * Cut in one with this panel: `uv` is in the panel's flat frame, and
   * `joinPath` (from its first shared point round its own edges to its last)
   * takes the place of the stretch of the panel's outline between them.
   */
  joinPanel?: string;
  joinPath?: number[];
  /** How far it had to stretch to lie flat (cut from a modelled shape). */
  strain95?: number;
  /**
   * What in the draft made it (`collar`, `pockets.0`, `belt`, `beltLoops`,
   * `lapels`, `trims.2`, `attached.1`): the pieces one entry makes are
   * detached together (garmentDetach).
   */
  source?: string;
  /** Runs of its own points with elastic in them (GarmentAttachment.elastics): local indices in order, and how they are drawn in. */
  elasticRuns?: { locals: number[]; ratio?: number; stiffness?: number }[];
  /** The garment line its sewn side is sewn along, when it is one (a collar's neckline, a ruffle's hem): what the pattern names that edge. */
  sewnLine?: string;
  /** The piece it is cut as the mirror image of (an insert either side): the two cut as a pair. */
  mirror?: string;
  /** Grain angle in degrees relative to +v (0 = straight/warp, 90 = cross-grain, 45 = true bias). */
  grain?: number;
  /** Omit from 2D sewing pattern export (e.g. bought cordage/laces, not cut fabric yardage). */
  noPattern?: boolean;
}

type V3 = number[];
const sub = (a: V3, b: V3) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a: V3, b: V3) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const unit = (a: V3) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };

const flatGridCache = new WeakMap<HostPanel, { cell: number; buckets: Map<number, number[]>; u0: number; v0: number }>();

function panelFlatGrid(panel: HostPanel) {
  let g = flatGridCache.get(panel);
  if (g) return g;
  let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
  for (const [u, v] of panel.uv) { u0 = Math.min(u0, u); u1 = Math.max(u1, u); v0 = Math.min(v0, v); v1 = Math.max(v1, v); }
  const cell = Math.max(0.015, Math.max(u1 - u0, v1 - v0) / 32);
  const key = (iu: number, iv: number) => (iu + 2048) * 4096 + (iv + 2048);
  const buckets = new Map<number, number[]>();
  for (let t = 0; t < panel.tris.length; t += 3) {
    const a = panel.uv[panel.tris[t]], b = panel.uv[panel.tris[t + 1]], c = panel.uv[panel.tris[t + 2]];
    const i0 = Math.floor((Math.min(a[0], b[0], c[0]) - u0) / cell), i1 = Math.floor((Math.max(a[0], b[0], c[0]) - u0) / cell);
    const j0 = Math.floor((Math.min(a[1], b[1], c[1]) - v0) / cell), j1 = Math.floor((Math.max(a[1], b[1], c[1]) - v0) / cell);
    for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) {
      const kk = key(i, j), list = buckets.get(kk);
      if (list) list.push(t); else buckets.set(kk, [t]);
    }
  }
  g = { cell, buckets, u0, v0 };
  flatGridCache.set(panel, g);
  return g;
}

/** A point in a panel's flat layout: the triangle it is in (or nearest), and where. */
export function locateFlat(panel: HostPanel, q: number[]): { t: number; bary: [number, number, number]; inside: boolean } {
  const g = panelFlatGrid(panel);
  const iu = Math.floor((q[0] - g.u0) / g.cell), iv = Math.floor((q[1] - g.v0) / g.cell);
  const hit = g.buckets.get((iu + 2048) * 4096 + (iv + 2048));
  if (hit) {
    for (const t of hit) {
      const a = panel.uv[panel.tris[t]], b = panel.uv[panel.tris[t + 1]], c = panel.uv[panel.tris[t + 2]];
      const d = (b[1] - c[1]) * (a[0] - c[0]) + (c[0] - b[0]) * (a[1] - c[1]);
      if (Math.abs(d) < 1e-14) continue;
      const l0 = ((b[1] - c[1]) * (q[0] - c[0]) + (c[0] - b[0]) * (q[1] - c[1])) / d;
      const l1 = ((c[1] - a[1]) * (q[0] - c[0]) + (a[0] - c[0]) * (q[1] - c[1])) / d;
      const l2 = 1 - l0 - l1;
      const out = Math.max(0, -l0) + Math.max(0, -l1) + Math.max(0, -l2);
      if (out < 1e-9) {
        const cl = [Math.max(0, l0), Math.max(0, l1), Math.max(0, l2)], s = cl[0] + cl[1] + cl[2] || 1;
        return { t, bary: [cl[0] / s, cl[1] / s, cl[2] / s], inside: true };
      }
    }
  }
  // Point is outside all panel triangles: search outward by 2D grid rings using exact Euclidean triangle distance.
  let best = { t: 0, bary: [1, 0, 0] as [number, number, number], inside: false }, bestOut = Infinity;
  for (let t = 0; t < panel.tris.length; t += 3) {
    const a = panel.uv[panel.tris[t]], b = panel.uv[panel.tris[t + 1]], c = panel.uv[panel.tris[t + 2]];
    const d = (b[1] - c[1]) * (a[0] - c[0]) + (c[0] - b[0]) * (a[1] - c[1]);
    if (Math.abs(d) < 1e-14) continue;
    const l0 = ((b[1] - c[1]) * (q[0] - c[0]) + (c[0] - b[0]) * (q[1] - c[1])) / d;
    const l1 = ((c[1] - a[1]) * (q[0] - c[0]) + (a[0] - c[0]) * (q[1] - c[1])) / d;
    const l2 = 1 - l0 - l1;
    const out = Math.max(0, -l0) + Math.max(0, -l1) + Math.max(0, -l2);
    if (out < bestOut) {
      bestOut = out;
      const cl = [Math.max(0, l0), Math.max(0, l1), Math.max(0, l2)], s = cl[0] + cl[1] + cl[2] || 1;
      best = { t, bary: [cl[0] / s, cl[1] / s, cl[2] / s], inside: out < 1e-9 };
      if (best.inside) break;
    }
  }
  return best;
}

/** A tack at a flat point of a panel, `offset` out, and where that puts the add-on's point. */
export function flatTack(panel: HostPanel, q: number[], x: number[][], offset: number, lift: boolean, local: number): { tack: AddOnTack; at: V3 } {
  const { t, bary } = locateFlat(panel, q);
  const ids = [panel.tris[t], panel.tris[t + 1], panel.tris[t + 2]];
  const p = ids.map((i) => panel.particles[i]);
  const n = unit([0, 1, 2].map((k) => ids.reduce((acc, i, j) => acc + bary[j] * panel.normal(i)[k], 0)));
  const pos = [0, 1, 2].map((k) => p.reduce((acc, i, j) => acc + bary[j] * x[i][k], 0));
  // Wound so the triangle's own normal faces out, as the solver reads it.
  const flip = dot(cross(sub(x[p[1]], x[p[0]]), sub(x[p[2]], x[p[0]])), n) < 0;
  const tri: [number, number, number] = flip ? [p[0], p[2], p[1]] : [p[0], p[1], p[2]];
  const b: [number, number, number] = flip ? [bary[0], bary[2], bary[1]] : bary;
  return { tack: { local, tri, bary: b, offset, lift }, at: [pos[0] + n[0] * offset, pos[1] + n[1] * offset, pos[2] + n[2] * offset] };
}

/** Panels a name picks: itself, or with an L or R after it (`front` takes frontL and frontR, as `cuff` takes both cuffs). */
export const panelsNamed = (panels: HostPanel[], name: string) => panels.filter((p) => p.name === name || (p.name.length === name.length + 1 && p.name.startsWith(name) && /[LR]$/.test(p.name)));

const bbox = (uv: number[][]) => {
  let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
  for (const [u, v] of uv) { u0 = Math.min(u0, u); u1 = Math.max(u1, u); v0 = Math.min(v0, v); v1 = Math.max(v1, v); }
  return { u0, u1, v0, v1 };
};

/**
 * How fine an add-on is meshed where it lies: no coarser than the garment
 * under it. Its triangles are chords of the curved cloth as the garment's
 * are; a coarser one dips through it wherever it is curved (a 15-point back
 * pocket, 4.5 cm edges over a seat meshed at 2.2 cm, sagged 3 mm through
 * it though every point stood 3.5 mm clear). The median flat edge of the
 * panel's triangles with a corner in the box (u0, v0)-(u1, v1); of the
 * whole panel if none.
 */
export function hostEdge(panel: HostPanel, u0: number, v0: number, u1: number, v1: number): number {
  const inBox = (q: number[]) => q[0] >= u0 && q[0] <= u1 && q[1] >= v0 && q[1] <= v1;
  const lens: number[] = [], all: number[] = [];
  for (let t = 0; t < panel.tris.length; t += 3) {
    const c = [panel.uv[panel.tris[t]], panel.uv[panel.tris[t + 1]], panel.uv[panel.tris[t + 2]]];
    const near = c.some(inBox);
    for (let e = 0; e < 3; e++) {
      const a = c[e], b = c[(e + 1) % 3], l = Math.hypot(a[0] - b[0], a[1] - b[1]);
      all.push(l);
      if (near) lens.push(l);
    }
  }
  const pick = lens.length ? lens : all;
  pick.sort((a, b) => a - b);
  return pick[pick.length >> 1] ?? Infinity;
}

/**
 * The add-on already on the garment lying furthest out along `n` from `pos`
 * (within 3 cm), if any: which piece, its triangle (local points, wound to
 * face along `n`), where on it, and how far out.
 */
export function topOver(pos: V3, n: V3, below: AddOnPiece[]): { height: number; piece: AddOnPiece; tri: [number, number, number]; bary: [number, number, number] } | null {
  let top: { height: number; piece: AddOnPiece; tri: [number, number, number]; bary: [number, number, number] } | null = null;
  for (const pc of below) {
    const P = pc.start, T = pc.tris;
    for (let t = 0; t < T.length; t += 3) {
      const a = P[T[t]], b = P[T[t + 1]], c = P[T[t + 2]];
      const e1 = sub(b, a), e2 = sub(c, a), h = cross(n, e2), det = dot(e1, h);
      if (Math.abs(det) < 1e-14) continue;
      const sv = sub(pos, a), u = dot(sv, h) / det;
      if (u < -0.02 || u > 1.02) continue;
      const q = cross(sv, e1), v = dot(n, q) / det;
      if (v < -0.02 || u + v > 1.02) continue;
      const along = dot(e2, q) / det;
      if (along > (top?.height ?? 0) && along < 0.03) {
        const cu = Math.max(0, Math.min(1, u)), cv = Math.max(0, Math.min(1 - cu, v));
        const bary: [number, number, number] = [1 - cu - cv, cu, cv];
        // Wound so the triangle's own normal faces along n, as the solver reads it.
        const flip = dot(cross(e1, e2), n) < 0;
        top = { height: along, piece: pc, tri: flip ? [T[t], T[t + 2], T[t + 1]] : [T[t], T[t + 1], T[t + 2]], bary: flip ? [bary[0], bary[2], bary[1]] : bary };
      }
    }
  }
  return top;
}

/**
 * How far out from the garment, along `n` from `pos`, the add-ons already on
 * it lie there (0 where none does): one sewn on over another (a belt loop
 * over a pocket's top) stacks on it rather than being sewn through it.
 */
export function heightOver(pos: V3, n: V3, below: AddOnPiece[]): number {
  return topOver(pos, n, below)?.height ?? 0;
}

/**
 * heightOver for many points against `below` as it stands now, its triangles
 * filed once in cells: placing a long ruffle in many pieces asked it of every
 * triangle sewn on so far for each point it tried, most of the build's time.
 * Each cell keeps topOver's order, so it finds the same triangle.
 */
export function heightsOver(below: AddOnPiece[]): (pos: V3, n: V3) => number {
  const cell = 0.04, key = (i: number, j: number, k: number) => ((i + 1024) * 2048 + (j + 1024)) * 2048 + (k + 1024);
  const cells = new Map<number, [AddOnPiece, number][]>();
  for (const pc of below) {
    const P = pc.start, T = pc.tris;
    for (let t = 0; t < T.length; t += 3) {
      const a = P[T[t]], b = P[T[t + 1]], c = P[T[t + 2]];
      // Anywhere topOver could take it from: on it (and 2% of its sides past) and up to 3 cm off it.
      const m = 0.03 + 0.02 * Math.max(Math.hypot(...sub(b, a)), Math.hypot(...sub(c, a)), Math.hypot(...sub(c, b))) + 1e-6;
      const lo = [0, 1, 2].map((q) => Math.floor((Math.min(a[q], b[q], c[q]) - m) / cell)), hi = [0, 1, 2].map((q) => Math.floor((Math.max(a[q], b[q], c[q]) + m) / cell));
      for (let i = lo[0]; i <= hi[0]; i++) for (let j = lo[1]; j <= hi[1]; j++) for (let k = lo[2]; k <= hi[2]; k++) {
        const kk = key(i, j, k);
        (cells.get(kk) ?? cells.set(kk, []).get(kk)!).push([pc, t]);
      }
    }
  }
  return (pos, n) => {
    const list = cells.get(key(Math.floor(pos[0] / cell), Math.floor(pos[1] / cell), Math.floor(pos[2] / cell)));
    let top = 0;
    for (const [pc, t] of list ?? []) {
      const P = pc.start, T = pc.tris, a = P[T[t]], b = P[T[t + 1]], c = P[T[t + 2]];
      const e1 = sub(b, a), e2 = sub(c, a), h = cross(n, e2), det = dot(e1, h);
      if (Math.abs(det) < 1e-14) continue;
      const sv = sub(pos, a), u = dot(sv, h) / det;
      if (u < -0.02 || u > 1.02) continue;
      const q = cross(sv, e1), v = dot(n, q) / det;
      if (v < -0.02 || u + v > 1.02) continue;
      const along = dot(e2, q) / det;
      if (along > top && along < 0.03) top = along;
    }
    return top;
  };
}

/** Clear of the garment as sewn on, and as a loop's middle stands off for a belt to pass under it. */
export const SEWN_OFF = 0.0024;
const LOOP_OFF = 0.0085, BELT_OFF = 0.0032;
/**
 * How far over what it laps a lapping end or edge starts, metres: a front
 * over the other at an opening (clothModel), a belt's end over its start, as
 * a button stand's edge over the under front (standPiece). Started in one
 * place, the two lay in each other's surface and the first settle pushed
 * each through the other.
 */
export const LAP_OFF = 0.0045;

/**
 * How far the patch (flat `uv` + `c` on `panel`, its points at `start`, set
 * out by its tacks' offsets) comes nearer the garment's points under it than
 * half the offset there, metres: 0 where it clears every one by that much.
 */
export function patchSag(panel: HostPanel, x: number[][], uv: number[][], tris: number[], c: number[], start: number[][], tacks: AddOnTack[]): number {
  let worst = 0;
  for (let i = 0; i < panel.uv.length; i++) {
    const q = [panel.uv[i][0] - c[0], panel.uv[i][1] - c[1]];
    for (let t = 0; t < tris.length; t += 3) {
      const a = uv[tris[t]], b = uv[tris[t + 1]], d0 = uv[tris[t + 2]];
      const d = (b[1] - d0[1]) * (a[0] - d0[0]) + (d0[0] - b[0]) * (a[1] - d0[1]);
      if (Math.abs(d) < 1e-14) continue;
      const l0 = ((b[1] - d0[1]) * (q[0] - d0[0]) + (d0[0] - b[0]) * (q[1] - d0[1])) / d;
      const l1 = ((d0[1] - a[1]) * (q[0] - d0[0]) + (a[0] - d0[0]) * (q[1] - d0[1])) / d;
      const l2 = 1 - l0 - l1;
      if (l0 < -1e-9 || l1 < -1e-9 || l2 < -1e-9) continue;
      const P = [start[tris[t]], start[tris[t + 1]], start[tris[t + 2]]], L = [l0, l1, l2];
      const at = [0, 1, 2].map((k) => L[0] * P[0][k] + L[1] * P[1][k] + L[2] * P[2][k]);
      // Its triangle's normal, the way the garment faces out there.
      let n = unit(cross(sub(P[1], P[0]), sub(P[2], P[0])));
      if (dot(n, panel.normal(i)) < 0) n = n.map((v) => -v);
      const want = 0.5 * (L[0] * tacks[tris[t]].offset + L[1] * tacks[tris[t + 1]].offset + L[2] * tacks[tris[t + 2]].offset);
      worst = Math.max(worst, want - dot(sub(at, x[panel.particles[i]]), n));
      break;
    }
  }
  return worst;
}

const surfaceCompCache = new WeakMap<number[], Map<number, number[]>>();

/**
 * Edge-connected triangle component of `hostTris` containing `seedVert`.
 * Sewn seams share vertices in `hostTris` so they belong to one continuous
 * component (crossed freely); open cuts/zippers have split lip vertices so
 * they form separate components (respected as true cloth boundaries).
 */
export function connectedSurfaceTris(hostTris: number[], seedVert: number): number[] {
  let byVert = surfaceCompCache.get(hostTris);
  if (!byVert) {
    byVert = new Map();
    const nTri = Math.floor(hostTris.length / 3);
    const edgeTris = new Map<string, number[]>();
    for (let ti = 0; ti < nTri; ti++) {
      const a = hostTris[3 * ti], b = hostTris[3 * ti + 1], c = hostTris[3 * ti + 2];
      for (const [p, q] of [[a, b], [b, c], [c, a]]) {
        const k = p < q ? `${p},${q}` : `${q},${p}`;
        (edgeTris.get(k) ?? edgeTris.set(k, []).get(k)!).push(ti);
      }
    }
    const visited = new Uint8Array(nTri);
    for (let start = 0; start < nTri; start++) {
      if (visited[start]) continue;
      const queue = [start];
      visited[start] = 1;
      const compTris: number[] = [];
      const compVerts = new Set<number>();
      for (let head = 0; head < queue.length; head++) {
        const ti = queue[head];
        const a = hostTris[3 * ti], b = hostTris[3 * ti + 1], c = hostTris[3 * ti + 2];
        compTris.push(a, b, c);
        compVerts.add(a); compVerts.add(b); compVerts.add(c);
        for (const [p, q] of [[a, b], [b, c], [c, a]]) {
          const k = p < q ? `${p},${q}` : `${q},${p}`;
          for (const nb of edgeTris.get(k) ?? []) {
            if (!visited[nb]) { visited[nb] = 1; queue.push(nb); }
          }
        }
      }
      for (const v of compVerts) byVert.set(v, compTris);
    }
    surfaceCompCache.set(hostTris, byVert);
  }
  return byVert.get(seedVert) ?? hostTris;
}

export interface SurfacePieceSpec {
  name: string;
  edges: { id: string; pts: [number, number][] }[];
  origin: V3;
  upHint: V3;
  rightHint?: V3;
  /** Boundary edge IDs sewn tight (`lift: false`, `SEWN_OFF`). */
  sewnEdges: Set<string>;
  /** True if interior vertices are also sewn tight (`lift: false`, e.g. flat/raised appliqué); false if free to lift (`lift: true`, e.g. pocket body, belt loop arch). */
  tackInterior: boolean;
  /** Outward offset for unsewn vertices (metres). */
  freeOff: number;
  /** Optional extra dome height per `(u, v)` (metres). */
  domeAt?: (u: number, v: number, onBoundary: boolean) => number;
  spacing: number;
  below?: AddOnPiece[];
}

/**
 * Generic 3D surface-piece placer: lays any 2D cloth outline (`edges`) onto
 * the continuous 3D sewn garment surface (`hostTris`) around `origin`, crossing
 * internal sewn seams (`centre`, `side`, `princess`, `yoke`, `dart`) seamlessly
 * while nudging strictly perpendicular to open garment edges if needed.
 */
export function placeSurfacePiece(
  spec: SurfacePieceSpec,
  hostTris: number[],
  x: number[][],
  normalOf: (p: number) => number[],
): AddOnPiece {
  const below = spec.below ?? [];
  const allPts = spec.edges.flatMap((e) => e.pts);
  const box = bbox(allPts);
  const wSpan = Math.max(0.006, box.u1 - box.u0), hSpan = Math.max(0.006, box.v1 - box.v0);
  const r = Math.max(
    Math.hypot(box.u0, box.v0),
    Math.hypot(box.u1, box.v0),
    Math.hypot(box.u1, box.v1),
    Math.hypot(box.u0, box.v1),
  );

  const seedHit = nearestTack(spec.origin, hostTris, x, normalOf, 0, false, 0);
  const compTris = connectedSurfaceTris(hostTris, seedHit.tack.tri[0]);

  const makeFrame = (pt: V3) => {
    const hit = nearestTack(pt, compTris, x, normalOf, 0, false, 0);
    const c3 = hit.at;
    const n0 = unit([0, 1, 2].map((k) => hit.tack.tri.reduce((acc, p, j) => acc + hit.tack.bary[j] * normalOf(p)[k], 0)));
    let up = [
      spec.upHint[0] - n0[0] * dot(spec.upHint, n0),
      spec.upHint[1] - n0[1] * dot(spec.upHint, n0),
      spec.upHint[2] - n0[2] * dot(spec.upHint, n0),
    ];
    if (Math.hypot(up[0], up[1], up[2]) < 1e-6) {
      const fb = Math.abs(n0[2]) < 0.9 ? [0, 0, 1] : [0, 1, 0];
      up = [fb[0] - n0[0] * dot(fb, n0), fb[1] - n0[1] * dot(fb, n0), fb[2] - n0[2] * dot(fb, n0)];
    }
    up = unit(up);
    let right: V3;
    if (spec.rightHint) {
      const rh = [
        spec.rightHint[0] - n0[0] * dot(spec.rightHint, n0),
        spec.rightHint[1] - n0[1] * dot(spec.rightHint, n0),
        spec.rightHint[2] - n0[2] * dot(spec.rightHint, n0),
      ];
      if (Math.hypot(rh[0], rh[1], rh[2]) > 1e-6) {
        right = unit(rh);
        let upOrtho = unit(cross(n0, right));
        if (dot(upOrtho, up) < 0) {
          right = [-right[0], -right[1], -right[2]];
          upOrtho = unit(cross(n0, right));
        }
        up = upOrtho;
      } else {
        right = unit(cross(up, n0));
      }
    } else {
      right = unit(cross(up, n0));
    }
    return { c3, right, up, n0 };
  };

  // Walk (u, v) along the curved surface in small tangent steps so curved limbs/waists
  // preserve true arc length and open-edge clamping is detected purely tangentially.
  const walkOnSurface = (frame: ReturnType<typeof makeFrame>, u: number, v: number) => {
    let cur = frame.c3, curUp = frame.up, curRight = frame.right, curN = frame.n0;
    let defU = 0, defV = 0;
    const vSteps = Math.max(1, Math.ceil(Math.abs(v) / 0.03));
    const dv = v / vSteps;
    if (Math.abs(dv) > 1e-9) {
      for (let s = 0; s < vSteps; s++) {
        const aim: V3 = [cur[0] + curUp[0] * dv, cur[1] + curUp[1] * dv, cur[2] + curUp[2] * dv];
        const hit = nearestTack(aim, compTris, x, normalOf, 0, false, 0);
        const resid = sub(hit.at, aim);
        defV += dot(resid, curUp);
        defU += dot(resid, curRight);
        cur = hit.at;
        curN = unit([0, 1, 2].map((k) => hit.tack.tri.reduce((acc, p, j) => acc + hit.tack.bary[j] * normalOf(p)[k], 0)));
        const nextUp = [curUp[0] - curN[0] * dot(curUp, curN), curUp[1] - curN[1] * dot(curUp, curN), curUp[2] - curN[2] * dot(curUp, curN)];
        if (Math.hypot(nextUp[0], nextUp[1], nextUp[2]) > 1e-6) {
          curUp = unit(nextUp);
          curRight = unit(cross(curUp, curN));
        }
      }
    }
    const uSteps = Math.max(1, Math.ceil(Math.abs(u) / 0.03));
    const du = u / uSteps;
    if (Math.abs(du) > 1e-9) {
      for (let s = 0; s < uSteps; s++) {
        const aim: V3 = [cur[0] + curRight[0] * du, cur[1] + curRight[1] * du, cur[2] + curRight[2] * du];
        const hit = nearestTack(aim, compTris, x, normalOf, 0, false, 0);
        const resid = sub(hit.at, aim);
        defU += dot(resid, curRight);
        defV += dot(resid, curUp);
        cur = hit.at;
        curN = unit([0, 1, 2].map((k) => hit.tack.tri.reduce((acc, p, j) => acc + hit.tack.bary[j] * normalOf(p)[k], 0)));
        const nextRight = [curRight[0] - curN[0] * dot(curRight, curN), curRight[1] - curN[1] * dot(curRight, curN), curRight[2] - curN[2] * dot(curRight, curN)];
        if (Math.hypot(nextRight[0], nextRight[1], nextRight[2]) > 1e-6) {
          curRight = unit(nextRight);
          curUp = unit(cross(curN, curRight));
        }
      }
    }
    return { pos: cur, n: curN, defU, defV };
  };

  // Nudge `frame` ONLY if an outline point steps off an open boundary of `compTris`
  // (tangential residual > 1.5 mm), strictly inward from that violated open boundary.
  let frame = makeFrame(seedHit.at);
  for (let it = 0; it < 8; it++) {
    let shiftU = 0, shiftV = 0;
    for (const [u, v] of allPts) {
      const w = walkOnSurface(frame, u, v);
      if (Math.abs(w.defU) > Math.abs(shiftU)) shiftU = w.defU;
      if (Math.abs(w.defV) > Math.abs(shiftV)) shiftV = w.defV;
    }
    if (Math.hypot(shiftU, shiftV) < 1.5e-3) break;
    frame = makeFrame([
      frame.c3[0] + frame.right[0] * shiftU + frame.up[0] * shiftV,
      frame.c3[1] + frame.right[1] * shiftU + frame.up[1] * shiftV,
      frame.c3[2] + frame.right[2] * shiftU + frame.up[2] * shiftV,
    ]);
  }

  // Host edge length and nearby host vertices within `r + 0.025` for chord-sag clearance.
  const lens: number[] = [];
  const nearVertSet = new Set<number>();
  const reach = r + 0.025;
  for (let t = 0; t < compTris.length; t += 3) {
    const ia = compTris[t], ib = compTris[t + 1], ic = compTris[t + 2];
    const a = x[ia], b = x[ib], c = x[ic];
    const near = [a, b, c].some((q) => Math.hypot(q[0] - frame.c3[0], q[1] - frame.c3[1], q[2] - frame.c3[2]) <= reach);
    if (!near) continue;
    nearVertSet.add(ia); nearVertSet.add(ib); nearVertSet.add(ic);
    lens.push(
      Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]),
      Math.hypot(b[0] - c[0], b[1] - c[1], b[2] - c[2]),
      Math.hypot(c[0] - a[0], c[1] - a[1], c[2] - a[2]),
    );
  }
  lens.sort((p, q) => p - q);
  const medHost = lens.length ? lens[lens.length >> 1] : spec.spacing;
  const nearVerts = [...nearVertSet];

  const surfaceSag = (uv: number[][], tris: number[], start: number[][], tacks: AddOnTack[]): number => {
    let worst = 0;
    for (const vp of nearVerts) {
      const hp = x[vp];
      const rel = sub(hp, frame.c3);
      const q = [dot(rel, frame.right), dot(rel, frame.up)];
      if (q[0] < box.u0 - 1e-4 || q[0] > box.u1 + 1e-4 || q[1] < box.v0 - 1e-4 || q[1] > box.v1 + 1e-4) continue;
      const hn = normalOf(vp);
      for (let t = 0; t < tris.length; t += 3) {
        const i0 = tris[t], i1 = tris[t + 1], i2 = tris[t + 2];
        const a = uv[i0], b = uv[i1], d0 = uv[i2];
        const det = (b[1] - d0[1]) * (a[0] - d0[0]) + (d0[0] - b[0]) * (a[1] - d0[1]);
        if (Math.abs(det) < 1e-14) continue;
        const l0 = ((b[1] - d0[1]) * (q[0] - d0[0]) + (d0[0] - b[0]) * (q[1] - d0[1])) / det;
        const l1 = ((d0[1] - a[1]) * (q[0] - d0[0]) + (a[0] - d0[0]) * (q[1] - d0[1])) / det;
        const l2 = 1 - l0 - l1;
        if (l0 < -1e-9 || l1 < -1e-9 || l2 < -1e-9) continue;
        const P0 = start[i0], P1 = start[i1], P2 = start[i2];
        const at = [0, 1, 2].map((k) => l0 * P0[k] + l1 * P1[k] + l2 * P2[k]);
        let nTri = unit(cross(sub(P1, P0), sub(P2, P0)));
        if (dot(nTri, hn) < 0) nTri = [-nTri[0], -nTri[1], -nTri[2]];
        const want = 0.5 * (l0 * tacks[i0].offset + l1 * tacks[i1].offset + l2 * tacks[i2].offset);
        worst = Math.max(worst, want - dot(sub(at, hp), nTri));
        break;
      }
    }
    return worst;
  };

  const onePass = (step: number) => {
    const m = meshOutline(spec.edges, step);
    const onSewn = new Set<number>();
    const onBoundary = new Set<number>();
    for (const e of spec.edges) {
      const verts = m.edgeVerts[e.id] ?? [];
      for (const vi of verts) {
        onBoundary.add(vi);
        if (spec.sewnEdges.has(e.id)) onSewn.add(vi);
      }
    }
    const tacks: AddOnTack[] = [], start: number[][] = [];
    m.uv.forEach(([u, v], i) => {
      const sewnHere = onSewn.has(i);
      const lift = sewnHere ? false : !spec.tackInterior;
      const dome = spec.domeAt ? spec.domeAt(u, v, onBoundary.has(i)) : 0;
      const w = walkOnSurface(frame, u, v);
      let off = (sewnHere ? SEWN_OFF : spec.freeOff) + dome;
      if (below.length) {
        off = Math.max(off, heightOver(w.pos, w.n, below) + SEWN_OFF + dome);
      }
      const { tack, at } = nearestTack(w.pos, compTris, x, normalOf, off, lift, i);
      tacks.push(tack);
      start.push(at);
    });
    return { m, tacks, start };
  };

  let step = Math.max(0.003, Math.min(spec.spacing, Math.min(wSpan, hSpan) / 3, medHost));
  let made = onePass(step);
  for (let k = 0; k < 5 && step > 0.004 && surfaceSag(made.m.uv, made.m.tris, made.start, made.tacks) > 0; k++) {
    made = onePass((step *= 0.75));
  }
  const outline = spec.edges.flatMap((e) => made.m.edgeVerts[e.id].slice(0, -1));
  return { name: spec.name, rgba: [0, 0, 0, 1], uv: made.m.uv, tris: made.m.tris, outline, start: made.start, tacks: made.tacks };
}

/** Pockets: on the panels named, at `at` (fractions across and up the panel; mirrored on a right-hand panel), sewn round three sides, open at the top. */
export function pocketPieces(
  pockets: GarmentPocket[],
  panels: HostPanel[],
  x: number[][],
  spacing: number,
  colour: number[],
  hostTris?: number[],
  normalOf?: (p: number) => number[],
): AddOnPiece[] {
  const out: AddOnPiece[] = [];
  if (!pockets.length) return out;
  const allTris = hostTris ?? panels.flatMap((hp) => hp.tris.map((l) => hp.particles[l]));
  const normMap = normalOf ? null : (() => {
    const mp = new Map<number, number[]>();
    for (const hp of panels) hp.particles.forEach((p, l) => { if (!mp.has(p)) mp.set(p, hp.normal(l)); });
    return mp;
  })();
  const normFn = normalOf ?? ((p: number) => normMap!.get(p) ?? [0, 0, 1]);
  for (const [k, pk] of pockets.entries()) {
    for (const panel of panelsNamed(panels, pk.panel)) {
      const box = bbox(panel.uv);
      const [fu, fv] = pk.at ?? [0.5, 0.6];
      const across = panel.name.endsWith('R') ? 1 - fu : fu;
      const w = pk.width ?? 0.11, h = pk.height ?? 0.12, point = 0.1 * h;
      const centreUv = [box.u0 + across * (box.u1 - box.u0), box.v0 + fv * (box.v1 - box.v0)];
      const origin = flatTack(panel, centreUv, x, 0, false, 0).at;
      const dv = Math.max(0.01, 0.05 * (box.v1 - box.v0));
      const upPt = flatTack(panel, [centreUv[0], Math.min(box.v1, centreUv[1] + dv)], x, 0, false, 0).at;
      const upRaw = sub(upPt, origin);
      const upHint: V3 = Math.hypot(upRaw[0], upRaw[1], upRaw[2]) > 1e-5 ? unit(upRaw) : [0, 0, 1];
      const edges = [
        { id: 'bottom', pts: [[-w / 2, -h / 2], [0, -h / 2 - point], [w / 2, -h / 2]] as [number, number][] },
        { id: 'right', pts: [[w / 2, -h / 2], [w / 2, h / 2]] as [number, number][] },
        { id: 'top', pts: [[w / 2, h / 2], [-w / 2, h / 2]] as [number, number][] },
        { id: 'left', pts: [[-w / 2, h / 2], [-w / 2, -h / 2]] as [number, number][] },
      ];
      const piece = placeSurfacePiece(
        {
          name: `pocket_${panel.name}`,
          edges,
          origin,
          upHint,
          sewnEdges: new Set(['left', 'bottom', 'right']),
          tackInterior: false,
          freeOff: SEWN_OFF + 0.0006,
          spacing,
          below: out,
        },
        allTris,
        x,
        normFn,
      );
      piece.rgba = pk.rgba ?? [colour[0] * 0.86, colour[1] * 0.86, colour[2] * 0.86, colour[3] ?? 1];
      if (!pk.rgba) piece.tint = 0.86;
      piece.source = `pockets.${k}`;
      out.push(piece);
    }
  }
  return out;
}

/**
 * The line a belt follows: closed polylines round the garment, as particle
 * positions. Along a named line of it, carried down the surface by half the
 * belt's width; or round it at a height, on the body (round the limbs only
 * where the body has none there: both ankles).
 */
export function beltPaths(belt: Omit<GarmentBelt, 'at'> & { at?: number }, width: number, lines: { run: number[]; closed: boolean }[], hostTris: number[], partOf: (particle: number) => string, x: number[][], normalOf: (particle: number) => number[]): V3[][] {
  const paths: V3[][] = [];
  if (belt.at === undefined) {
    // Into the garment from its edge: toward the triangles beside it (along a seam, with cloth both sides, down).
    const beside = new Map<number, number[]>();
    for (let t = 0; t < hostTris.length; t += 3) {
      const ids = [hostTris[t], hostTris[t + 1], hostTris[t + 2]];
      const c = [0, 1, 2].map((k) => (x[ids[0]][k] + x[ids[1]][k] + x[ids[2]][k]) / 3);
      for (const i of ids) { const acc = beside.get(i) ?? beside.set(i, [0, 0, 0]).get(i)!; for (let k = 0; k < 3; k++) acc[k] += c[k] - x[i][k]; }
    }
    for (const { run } of lines) {
      if (run.length < 3) continue;
      const pts = run.map((p, i) => {
        const prev = x[run[Math.max(0, i - 1)]], next = x[run[Math.min(run.length - 1, i + 1)]];
        const t = unit(sub(next, prev)), n = normalOf(p);
        let d = unit(cross(n, t));
        const inward = beside.get(p) ?? [0, 0, -1], lean = dot(inward, d), along = Math.hypot(...(inward as [number, number, number]));
        if (Math.abs(lean) > 0.2 * along ? lean < 0 : d[2] > 0) d = [-d[0], -d[1], -d[2]];
        const off = width / 2 + 0.004;
        return [x[p][0] + d[0] * off, x[p][1] + d[1] * off, x[p][2] + d[2] * off];
      });
      paths.push(pts);
    }
    return paths;
  }
  // Round at a height: each triangle across it gives a segment, chained by the edges they cross.
  const z = belt.at, seg = new Map<string, string[]>(), where = new Map<string, V3>(), part = new Map<string, string>();
  const key = (a: number, b: number) => (a < b ? `${a},${b}` : `${b},${a}`);
  for (let t = 0; t < hostTris.length; t += 3) {
    const ids = [hostTris[t], hostTris[t + 1], hostTris[t + 2]];
    const crossings: string[] = [];
    for (let e = 0; e < 3; e++) {
      const a = ids[e], b = ids[(e + 1) % 3], za = x[a][2] - z, zb = x[b][2] - z;
      if ((za < 0) === (zb < 0)) continue;
      const k = key(a, b), f = za / (za - zb);
      where.set(k, [0, 1, 2].map((q) => x[a][q] + (x[b][q] - x[a][q]) * f));
      part.set(k, partOf(a));
      crossings.push(k);
    }
    if (crossings.length !== 2) continue;
    (seg.get(crossings[0]) ?? seg.set(crossings[0], []).get(crossings[0])!).push(crossings[1]);
    (seg.get(crossings[1]) ?? seg.set(crossings[1], []).get(crossings[1])!).push(crossings[0]);
  }
  const loops: { pts: V3[]; onBody: boolean }[] = [], seen = new Set<string>();
  // Visit open degree-1 endpoints before closed degree-2 cycles so open/clipped contours never split mid-run.
  const orderedStarts = [...seg.keys()].sort((ka, kb) => (seg.get(ka)!.length - seg.get(kb)!.length));
  for (const start of orderedStarts) {
    if (seen.has(start)) continue;
    const nbrs = (seg.get(start) ?? []).filter((k) => !seen.has(k));
    const walk = (seed: string): string[] => {
      const out: string[] = [];
      for (let cur = seed; ;) {
        seen.add(cur);
        out.push(cur);
        const nxt = (seg.get(cur) ?? []).find((k) => !seen.has(k));
        if (!nxt) break;
        cur = nxt;
      }
      return out;
    };
    seen.add(start);
    const fwd = nbrs[0] ? walk(nbrs[0]) : [];
    const restNbr = (seg.get(start) ?? []).find((k) => !seen.has(k));
    const bwd = restNbr ? walk(restNbr) : [];
    const chainKeys = [...bwd.reverse(), start, ...fwd];
    if (chainKeys.length >= 6) {
      let skinCount = 0;
      for (const k of chainKeys) if (part.get(k) === 'skin') skinCount++;
      loops.push({ pts: chainKeys.map((k) => where.get(k)!), onBody: skinCount * 2 >= chainKeys.length });
    }
  }
  const onBody = loops.filter((l) => l.onBody);
  return (onBody.length ? onBody : loops).map((l) => l.pts);
}

const tackGridCache = new WeakMap<number[], WeakMap<number[][], { cell: number; buckets: Map<number, number[]>; maxR: number; lo: number[]; hi: number[] }>>();

function hostTackGrid(hostTris: number[], x: number[][]) {
  let byX = tackGridCache.get(hostTris);
  if (!byX) { byX = new WeakMap(); tackGridCache.set(hostTris, byX); }
  let g = byX.get(x);
  if (g) return g;
  const cell = 0.035;
  const key = (i: number, j: number, k: number) => ((i + 1024) * 2048 + (j + 1024)) * 2048 + (k + 1024);
  const buckets = new Map<number, number[]>();
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  let maxR = 0;
  for (let t = 0; t < hostTris.length; t += 3) {
    const a = x[hostTris[t]], b = x[hostTris[t + 1]], c = x[hostTris[t + 2]];
    const cx = (a[0] + b[0] + c[0]) / 3, cy = (a[1] + b[1] + c[1]) / 3, cz = (a[2] + b[2] + c[2]) / 3;
    const r = Math.max(Math.hypot(a[0] - cx, a[1] - cy, a[2] - cz), Math.hypot(b[0] - cx, b[1] - cy, b[2] - cz), Math.hypot(c[0] - cx, c[1] - cy, c[2] - cz));
    if (r > maxR) maxR = r;
    const ci = [Math.floor(cx / cell), Math.floor(cy / cell), Math.floor(cz / cell)];
    for (let q = 0; q < 3; q++) { lo[q] = Math.min(lo[q], ci[q]); hi[q] = Math.max(hi[q], ci[q]); }
    const kk = key(ci[0], ci[1], ci[2]), list = buckets.get(kk);
    if (list) list.push(t); else buckets.set(kk, [t]);
  }
  g = { cell, buckets, maxR, lo, hi };
  byX.set(x, g);
  return g;
}

/** Nearest point on the garment's triangles to `q`, as a tack `offset` out (wound to face out by `normalOf`). */
export function nearestTack(q: V3, hostTris: number[], x: number[][], normalOf: (p: number) => number[], offset: number, lift: boolean, local: number): { tack: AddOnTack; at: V3 } {
  let best = { d: Infinity, t: 0, bary: [1, 0, 0] as [number, number, number], p: q };
  if (hostTris.length >= 60) {
    const g = hostTackGrid(hostTris, x), cell = g.cell, ci = q.map((v) => Math.floor(v / cell));
    const key = (i: number, j: number, k: number) => ((i + 1024) * 2048 + (j + 1024)) * 2048 + (k + 1024);
    const maxRing = Math.max(Math.abs(g.lo[0] - ci[0]), Math.abs(g.hi[0] - ci[0]), Math.abs(g.lo[1] - ci[1]), Math.abs(g.hi[1] - ci[1]), Math.abs(g.lo[2] - ci[2]), Math.abs(g.hi[2] - ci[2]));
    const margin = g.maxR + cell * Math.SQRT2;
    for (let r = 0; r <= maxRing; r++) {
      if (r > 1 && best.d < (r - 1) * cell - margin) break;
      const k0 = Math.max(-r, g.lo[2] - ci[2]), k1 = Math.min(r, g.hi[2] - ci[2]);
      for (let i = Math.max(-r, g.lo[0] - ci[0]); i <= Math.min(r, g.hi[0] - ci[0]); i++) {
        for (let j = Math.max(-r, g.lo[1] - ci[1]); j <= Math.min(r, g.hi[1] - ci[1]); j++) {
          const side = Math.abs(i) === r || Math.abs(j) === r;
          for (let k = side ? k0 : -r; k <= (side ? k1 : r); k += side || r === 0 ? 1 : 2 * r) {
            if (k < k0 || k > k1) continue;
            const list = g.buckets.get(key(ci[0] + i, ci[1] + j, ci[2] + k));
            if (!list) continue;
            for (const t of list) {
              const a = x[hostTris[t]], b = x[hostTris[t + 1]], c = x[hostTris[t + 2]];
              const ab = sub(b, a), ac = sub(c, a), ap = sub(q, a);
              const d1 = dot(ab, ap), d2 = dot(ac, ap), d3 = dot(ab, ab), d4 = dot(ab, ac), d5 = dot(ac, ac), den = d3 * d5 - d4 * d4;
              let v = den > 1e-14 ? (d5 * d1 - d4 * d2) / den : 0, w = den > 1e-14 ? (d3 * d2 - d4 * d1) / den : 0;
              v = Math.max(0, Math.min(1, v)); w = Math.max(0, Math.min(1 - v, w));
              const p = [a[0] + ab[0] * v + ac[0] * w, a[1] + ab[1] * v + ac[1] * w, a[2] + ab[2] * v + ac[2] * w];
              const d = Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
              if (d < best.d) best = { d, t, bary: [1 - v - w, v, w], p };
            }
          }
        }
      }
    }
  }
  if (!Number.isFinite(best.d)) {
    for (let t = 0; t < hostTris.length; t += 3) {
      const a = x[hostTris[t]], b = x[hostTris[t + 1]], c = x[hostTris[t + 2]];
      const cx = (a[0] + b[0] + c[0]) / 3, cy = (a[1] + b[1] + c[1]) / 3, cz = (a[2] + b[2] + c[2]) / 3;
      const r = Math.max(Math.hypot(a[0] - cx, a[1] - cy, a[2] - cz), Math.hypot(b[0] - cx, b[1] - cy, b[2] - cz), Math.hypot(c[0] - cx, c[1] - cy, c[2] - cz));
      if (Math.hypot(q[0] - cx, q[1] - cy, q[2] - cz) - r > best.d) continue;
      const ab = sub(b, a), ac = sub(c, a), ap = sub(q, a);
      const d1 = dot(ab, ap), d2 = dot(ac, ap), d3 = dot(ab, ab), d4 = dot(ab, ac), d5 = dot(ac, ac), den = d3 * d5 - d4 * d4;
      let v = den > 1e-14 ? (d5 * d1 - d4 * d2) / den : 0, w = den > 1e-14 ? (d3 * d2 - d4 * d1) / den : 0;
      v = Math.max(0, Math.min(1, v)); w = Math.max(0, Math.min(1 - v, w));
      const p = [a[0] + ab[0] * v + ac[0] * w, a[1] + ab[1] * v + ac[1] * w, a[2] + ab[2] * v + ac[2] * w];
      const d = Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
      if (d < best.d) best = { d, t, bary: [1 - v - w, v, w], p };
    }
  }
  const ids: [number, number, number] = [hostTris[best.t], hostTris[best.t + 1], hostTris[best.t + 2]];
  const n = unit([0, 1, 2].map((k) => ids.reduce((acc, i, j) => acc + best.bary[j] * normalOf(i)[k], 0)));
  const flip = dot(cross(sub(x[ids[1]], x[ids[0]]), sub(x[ids[2]], x[ids[0]])), n) < 0;
  const tri: [number, number, number] = flip ? [ids[0], ids[2], ids[1]] : ids;
  const bary: [number, number, number] = flip ? [best.bary[0], best.bary[2], best.bary[1]] : best.bary;
  return { tack: { local, tri, bary, offset, lift }, at: [best.p[0] + n[0] * offset, best.p[1] + n[1] * offset, best.p[2] + n[2] * offset] };
}

/** Arc length along a closed polyline, and the point and direction at `s` along it. */
function closedCurve(pts: V3[]) {
  const cum = [0];
  for (let i = 1; i <= pts.length; i++) cum.push(cum[i - 1] + Math.hypot(...sub(pts[i % pts.length], pts[i - 1]) as [number, number, number]));
  const total = cum[pts.length];
  const at = (s: number) => {
    const u = ((s % total) + total) % total;
    let i = 1;
    while (i < cum.length - 1 && cum[i] < u) i++;
    const a = pts[i - 1], b = pts[i % pts.length], f = (u - cum[i - 1]) / Math.max(1e-12, cum[i] - cum[i - 1]);
    return { p: [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f], t: unit(sub(b, a)) };
  };
  return { total, at };
}

/**
 * A belt along each path, as cloth drawn in to `ratio` of the path's length
 * (so it pulls the garment in), its points tacked where they start, free to
 * lift; a buckle at its front; and, if asked, loops sewn to the garment over
 * it, top and bottom, their middles standing off for it to pass under.
 * Paths, `hostTris`, `wornPanels` and `normalOf` are the garment as worn
 * (`wornX`); the loops are sewn to `panels` as they are (`x`): the same, or
 * the pieces laid flat.
 */
export function beltPieces(belt: GarmentBelt, loops: number, paths: V3[][], hostTris: number[], _wornPanels: HostPanel[], _panels: HostPanel[], _x: number[][], wornX: number[][], normalOf: (p: number) => number[], spacing: number, colour: number[], withBelt: boolean, below: AddOnPiece[] = []): AddOnPiece[] {
  const out: AddOnPiece[] = [];
  const width = belt.width ?? 0.032;
  paths.forEach((path, k) => {
    // Start at the front: the point most to the -y.
    let i0 = 0;
    path.forEach((p, i) => { if (p[1] < path[i0][1]) i0 = i; });
    const loopPts = [...path.slice(i0), ...path.slice(0, i0)];
    const curve = closedCurve(loopPts);
    const suffix = paths.length > 1 ? `${k + 1}` : '';
    let beltPiece: AddOnPiece | null = null;
    if (withBelt) {
      // No coarser than the garment along its line (hostEdge): the median worn
      // edge of the garment's triangles with a corner within a belt's width of it.
      const lens: number[] = [];
      for (let t = 0; t < hostTris.length; t += 3) {
        const c = [wornX[hostTris[t]], wornX[hostTris[t + 1]], wornX[hostTris[t + 2]]];
        if (!c.some((q) => loopPts.some((p) => Math.hypot(q[0] - p[0], q[1] - p[1], q[2] - p[2]) < width))) continue;
        for (let e = 0; e < 3; e++) { const a = c[e], b = c[(e + 1) % 3]; lens.push(Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])); }
      }
      lens.sort((a, b) => a - b);
      const step = Math.min(spacing, width / 2.5, lens[lens.length >> 1] ?? Infinity);
      // Round the whole of its line, its two ends a step apart, not on top of each other (each through the other).
      const len = curve.total - step;
      const edges = [
        { id: 'bottom', pts: [[0, -width / 2], [len, -width / 2]] },
        { id: 'right', pts: [[len, -width / 2], [len, width / 2]] },
        { id: 'top', pts: [[len, width / 2], [0, width / 2]] },
        { id: 'left', pts: [[0, width / 2], [0, -width / 2]] },
      ] as { id: string; pts: [number, number][] }[];
      const m = meshOutline(edges, step);
      const tacks: AddOnTack[] = [], start: number[][] = [];
      // Its two ends meet at the front: the end laps over the start, risen to
      // it over the last two widths, not cut to meet it in its own surface.
      const lapFrom = len - 2 * width;
      m.uv.forEach(([u, v], i) => {
        const { p, t } = curve.at(u);
        const n = normalOf(nearestTack(p, hostTris, wornX, normalOf, 0, false, 0).tack.tri[0]);
        let up = unit(cross(t, n));
        if (up[2] < 0) up = [-up[0], -up[1], -up[2]];
        const q = [p[0] + up[0] * v, p[1] + up[1] * v, p[2] + up[2] * v];
        const lap = u > lapFrom ? LAP_OFF * Math.min(1, (u - lapFrom) / (len - lapFrom)) : 0;
        const { tack, at } = nearestTack(q, hostTris, wornX, normalOf, BELT_OFF + lap, true, i);
        // Where it lies over what is sewn on already (a pocket's top at the
        // waist), it rests on that, its own offset off it, and draws it in
        // with the cloth under it. Tacked to the garment through it, the
        // belt drawn in squeezed the pocket under it and it buckled up
        // through the belt.
        const surf = nearestTack(q, hostTris, wornX, normalOf, 0, true, i).at, dir = unit(sub(at, surf));
        const over = below.length ? topOver(surf, dir, below) : null;
        if (over) {
          const P = over.piece.start, pos = [0, 1, 2].map((k) => over.bary[0] * P[over.tri[0]][k] + over.bary[1] * P[over.tri[1]][k] + over.bary[2] * P[over.tri[2]][k]);
          tacks.push({ local: i, tri: over.tri, bary: over.bary, offset: BELT_OFF + lap, lift: true, onPiece: over.piece.name });
          start.push([pos[0] + dir[0] * (BELT_OFF + lap), pos[1] + dir[1] * (BELT_OFF + lap), pos[2] + dir[2] * (BELT_OFF + lap)]);
          return;
        }
        tacks.push(tack);
        start.push(at);
      });
      const outline = edges.flatMap((e) => m.edgeVerts[e.id].slice(0, -1));
      const buckle: GarmentTrim = { kind: 'buckle', along: 'left', size: width * 1.15 };
      out.push(beltPiece = {
        name: `belt${suffix}`, rgba: belt.rgba ?? [0.18, 0.12, 0.08, 1], material: belt.material ?? 'leather', source: 'belt',
        uv: m.uv, tris: m.tris, outline, start, tacks, shrink: Math.max(0.8, Math.min(1, belt.ratio ?? 0.97)),
        ...(belt.buckle !== false ? { trims: m.edgeVerts.left.map((local, j, arr) => (j === Math.floor(arr.length / 2) ? { trim: buckle, local } : null)).filter((q): q is { trim: GarmentTrim; local: number } => q !== null) } : {}),
      });
    }
    // Loops, evenly round from the back, placed directly in 3D on the continuous
    // garment surface `hostTris` so any count, height, or seam crossing works cleanly.
    const loopW = 0.013, loopH = width * 1.4;
    const loopEdges = [
      { id: 'bottom', pts: [[-loopW / 2, -loopH / 2], [loopW / 2, -loopH / 2]] as [number, number][] },
      { id: 'right', pts: [[loopW / 2, -loopH / 2], [loopW / 2, loopH / 2]] as [number, number][] },
      { id: 'top', pts: [[loopW / 2, loopH / 2], [-loopW / 2, loopH / 2]] as [number, number][] },
      { id: 'left', pts: [[-loopW / 2, loopH / 2], [-loopW / 2, -loopH / 2]] as [number, number][] },
    ];
    const loopBelow = beltPiece ? [...below, beltPiece] : below;
    for (let j = 0; j < loops; j++) {
      const { p, t } = curve.at(curve.total * (j + (loops % 2 ? 0 : 0.5)) / loops + curve.total / 2);
      const n = normalOf(nearestTack(p, hostTris, wornX, normalOf, 0, false, 0).tack.tri[0]);
      let up = unit(cross(t, n));
      if (up[2] < 0) up = [-up[0], -up[1], -up[2]];
      const piece = placeSurfacePiece(
        {
          name: `beltLoop${suffix}_${j + 1}`,
          edges: loopEdges,
          origin: p,
          upHint: up,
          rightHint: t,
          sewnEdges: new Set(['top', 'bottom']),
          tackInterior: false,
          freeOff: LOOP_OFF,
          spacing,
          below: loopBelow,
        },
        hostTris,
        wornX,
        normalOf,
      );
      piece.rgba = [colour[0] * 0.78, colour[1] * 0.78, colour[2] * 0.78, colour[3] ?? 1];
      piece.tint = 0.78;
      piece.source = 'beltLoops';
      out.push(piece);
    }
  });
  return out;
}

/**
 * A button stand: where an opening is buttoned, the front that laps over
 * carries a strip `width` wide on from its edge, lying over the other front
 * (tacked down to it where `fastened`), the buttons through its holes down
 * its middle. `run` is the opening's shell points in order; `over` and
 * `under` the fronts either side (each with its shell points, `wornOf`);
 * `buttonAt` the run's points with a button. Wider than the under front is
 * across anywhere, it runs off that front's far edge, and `pastEdge` is told
 * how far across it the front is at its narrowest.
 */
export function standPiece(name: string, run: number[], over: HostPanel, under: HostPanel, overShell: number[], underShell: number[], width: number, buttonAt: Set<number>, button: GarmentTrim, fastened: boolean | number, x: number[][], pastEdge?: (across: number) => void, joined: AddOnPiece[] = [], stopAtEnd: [boolean, boolean] = [false, false], lapOff = LAP_OFF, allUnderTris?: number[], allNormalOf?: (p: number) => number[]): AddOnPiece | null {
  const uLocal = run.map((g) => underShell.indexOf(g)), oLocal = run.map((g) => overShell.indexOf(g));
  if (uLocal.some((l) => l < 0) || oLocal.some((l) => l < 0) || run.length < 3) return null;
  const box = bbox(under.uv), mid = [(box.u0 + box.u1) / 2, (box.v0 + box.v1) / 2];
  // Rows across it no farther apart than the under front is meshed where it
  // lies (an even number, the buttons down the middle one): its triangles are
  // chords of the front's curve, and two rows across a wide stand dipped
  // through it (0.18 m: 9 cm chords round the chest sagged ~7 mm through a
  // strip held 3.5 mm off, 241-679 crossings at the start).
  const runBox = bbox(uLocal.map((l) => under.uv[l]));
  const ROWS = 2 * Math.max(1, Math.ceil(width / (2 * hostEdge(under, runBox.u0 - width, runBox.v0 - width, runBox.u1 + width, runBox.v1 + width))));
  // Each column laid across the under front as it is worn, a row's step at a
  // time, each point the nearest on the front's worn cloth to one step on
  // from the last: a stand is the over front's cloth lying over the under
  // front made up, not cut into it. Found through the under front's flat
  // pattern instead, a wide stand's far rows fell in the wedge a dart takes
  // out of it and all came to rest on one leg of the dart, the strip folded
  // over itself there (0.18 m, female: 3 crossings, 27-42 at 0.25 m).
  const OFF = lapOff, step = width / ROWS;
  const localOf = new Map(under.particles.map((pt, l) => [pt, l]));
  const underTris = allUnderTris ? connectedSurfaceTris(allUnderTris, under.particles[uLocal[0]]) : under.tris.map((l) => under.particles[l]);
  const normalOf = (pt: number) => {
    const loc = localOf.get(pt);
    return loc !== undefined ? under.normal(loc) : (allNormalOf ? allNormalOf(pt) : [0, 0, 1]);
  };
  const onCloth = (tk: AddOnTack) => [0, 1, 2].map((k) => tk.bary[0] * x[tk.tri[0]][k] + tk.bary[1] * x[tk.tri[1]][k] + tk.bary[2] * x[tk.tri[2]][k]);
  const tangent = (d: V3, n: V3) => { const k = dot(d, n); return unit([d[0] - n[0] * k, d[1] - n[1] * k, d[2] - n[2] * k]); };
  const runAt = (i: number) => x[under.particles[uLocal[Math.max(0, Math.min(run.length - 1, i))]]];
  const N = run.length;
  // First each column across the worn front, on its cloth (not yet offset).
  const arcs: number[] = [], P: V3[][] = [], edges: { tack: AddOnTack; at: V3 }[] = [];
  let arc = 0, across = Infinity;
  run.forEach((_, i) => {
    const q = under.uv[uLocal[i]], a = under.uv[uLocal[Math.max(0, i - 1)]], b = under.uv[uLocal[Math.min(N - 1, i + 1)]];
    if (i > 0) arc += Math.hypot(q[0] - under.uv[uLocal[i - 1]][0], q[1] - under.uv[uLocal[i - 1]][1]);
    arcs.push(arc);
    const t = [b[0] - a[0], b[1] - a[1]], tl = Math.hypot(t[0], t[1]) || 1;
    let n = [-t[1] / tl, t[0] / tl];
    if (n[0] * (mid[0] - q[0]) + n[1] * (mid[1] - q[1]) < 0) n = [-n[0], -n[1]];
    // Its edge is the over front's edge, lapping over the under front's:
    // started (and, fastened, held) its offset off it like the rest of the
    // strip, the over front's edge raised with it. Left where the fronts
    // meet, in the under front's own surface, the strip's edge started
    // through it and contact kept it there (108 crossings on the shirt, all
    // on this row).
    const edge = flatTack(under, q, x, OFF, true, 0);
    edges.push(edge);
    let prev = onCloth(edge.tack);
    const col: V3[] = [prev], nEdge = unit(sub(edge.at, prev));
    // Square off the opening on the worn cloth, toward the under front.
    const toward = sub(onCloth(flatTack(under, [q[0] + n[0] * step, q[1] + n[1] * step], x, 0, true, 0).tack), prev);
    let d = unit(cross(nEdge, sub(runAt(i + 1), runAt(i - 1))));
    if (dot(d, toward) < 0) d = [-d[0], -d[1], -d[2]];
    for (let j = 1; j <= ROWS; j++) {
      const aim = [prev[0] + d[0] * step, prev[1] + d[1] * step, prev[2] + d[2] * step];
      let got = nearestTack(aim, underTris, x, normalOf, OFF, true, 0);
      let here = onCloth(got.tack);
      // A step that finds no cloth under it has run off the under front's far edge.
      if (Math.hypot(...(sub(aim, here) as [number, number, number])) > 0.3 * step) across = Math.min(across, step * (j - 1));
      // Once more along the cloth it found, so each step is a step long on it.
      const moved = sub(here, prev);
      if (Math.hypot(moved[0], moved[1], moved[2]) > 0.5 * step) {
        const e = unit(moved);
        got = nearestTack([prev[0] + e[0] * step, prev[1] + e[1] * step, prev[2] + e[2] * step], underTris, x, normalOf, OFF, true, 0);
        here = onCloth(got.tack);
      }
      const nHere = unit(sub(got.at, here)), went = sub(here, prev);
      // Carried on the way it went, in the cloth's plane there (past the front's edge, as it was).
      if (Math.hypot(went[0], went[1], went[2]) > 0.5 * step) d = tangent(unit(went), nHere);
      else d = tangent(d, nHere);
      col.push(here);
      prev = here;
    }
    P.push(col);
  });
  if (across < width) pastEdge?.(across);
  // Then where it ends, top and bottom, as cut in one with its front. Squared
  // off the opening at each end instead, its top stopped short of the
  // neckline and left a wedge of the under front bare beside it, 6-14 mm deep
  // at its far edge as it comes and 68-88 mm at 0.18 m.
  const edgeUse = new Map<number, number[]>(), seen = new Map<string, number>();
  for (let t = 0; t < under.tris.length; t += 3) for (let e = 0; e < 3; e++) {
    const a = under.tris[t + e], b = under.tris[t + ((e + 1) % 3)], key = a < b ? `${a},${b}` : `${b},${a}`;
    seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  for (const [key, count] of seen) {
    if (count !== 1) continue;
    const [a, b] = key.split(',').map(Number);
    (edgeUse.get(a) ?? edgeUse.set(a, []).get(a)!).push(b);
    (edgeUse.get(b) ?? edgeUse.set(b, []).get(b)!).push(a);
  }
  const onRun = new Set(uLocal);
  // The under front's own edge on from an end of the opening (its local
  // points, from that end), never back along the opening; and whether a
  // piece cut in one with the front (`joined`: a lapel) goes on from there,
  // the opening carried on as its edge: the front's edge comes to a point it
  // shares within a few centimetres.
  const sharedLocal = new Set(joined.flatMap((pc) => (pc.shared ?? []).map((sh) => (sh.particle === undefined ? -1 : localOf.get(sh.particle) ?? -1))));
  const carriedOn = (end: 0 | 1) => {
    const l0 = uLocal[end ? N - 1 : 0], locals = [l0], used = new Set([l0]);
    let cur = l0, len = 0, goesOn = false;
    while (len < 2 * width + 0.3) {
      const next = (edgeUse.get(cur) ?? []).find((l) => !used.has(l) && !onRun.has(l));
      if (next === undefined) break;
      len += Math.hypot(...(sub(x[under.particles[next]], x[under.particles[cur]]) as [number, number, number]));
      if (len < 0.04 && sharedLocal.has(next)) goesOn = true;
      locals.push(next);
      used.add(next);
      cur = next;
    }
    return { curve: [P[end ? N - 1 : 0][0], ...locals.slice(1).map((l) => x[under.particles[l]])], goesOn };
  };
  const arcEnd = arcs[N - 1];
  // The column frame at a fraction across: point `o` metres out from the opening along column `i`.
  const colAt = (i: number, o: number): V3 => {
    const fj = Math.max(0, Math.min(ROWS, o / step)), j0 = Math.min(ROWS - 1, Math.floor(fj)), f = fj - j0;
    return P[i][j0].map((v, q) => v + (P[i][j0 + 1][q] - v) * f);
  };
  // How far on past the opening's end (`end` 1 the last point, 0 the first)
  // the stand runs at `o` out from it. Cut in one with its front, its end is
  // the edge that front carries on with there: the neckline (run on across
  // the lap to the under front's) or the hem, followed while it climbs away
  // from the opening's end and out across the stand, and carried straight on
  // from where it stops doing so (the neck point), ending on the front's edge
  // if that comes first (the shoulder seam). Where a lapel goes on from the
  // opening's end, the lap ends there, at the break: above it the lapel is
  // the extension. Followed up the lapel's front edge or the roll line
  // instead, the stands of lapelled fronts ran 14-25 cm up the chest beside
  // or under the lapel.
  const ends = [0, 1].map((end) => {
    const { curve, goesOn } = carriedOn(end as 0 | 1), i0 = end ? N - 1 : 0, i1 = end ? N - 2 : 1;
    if (goesOn || stopAtEnd[end] || N < 3) return { curve, turn: 0 };
    const T = P[i0][0], a = unit(sub(T, P[i1][0])), w0 = sub(P[i0][ROWS], T), w = unit(sub(w0, a.map((v) => v * dot(w0, a))));
    // The highest it climbs while it still runs out across the stand.
    let turn = 0;
    for (let k = 1; k < curve.length && dot(sub(curve[k], curve[k - 1]), w) > 0; k++) if (dot(sub(curve[k], T), a) > dot(sub(curve[turn], T), a)) turn = k;
    return { curve, turn };
  });
  const crossAt = (curve: V3[], T: V3, a: V3, w: V3) => {
    for (let k = 0; k + 1 < curve.length; k++) {
      const va = dot(sub(curve[k], T), w), vb = dot(sub(curve[k + 1], T), w);
      if (va > 0 === vb > 0 || va === vb) continue;
      const f = va / (va - vb);
      return dot(sub(curve[k].map((v, q) => v + (curve[k + 1][q] - v) * f), T), a);
    }
    return undefined;
  };
  const reach = (end: 0 | 1, o: number) => {
    if (o <= 0 || N < 3) return 0;
    const { curve, turn } = ends[end], i0 = end ? N - 1 : 0, i1 = end ? N - 2 : 1;
    // In the cloth's plane at the row's end: on along the row (`a`), and across it, away from the opening (`w`).
    const T = colAt(i0, o), a = unit(sub(T, colAt(i1, o))), w0 = sub(T, P[i0][0]), w = unit(sub(w0, a.map((v) => v * dot(w0, a))));
    let e = crossAt(curve.slice(0, turn + 1), T, a, w);
    if (e === undefined) {
      e = dot(sub(curve[turn], T), a);
      const rest = crossAt(curve.slice(turn), T, a, w);
      if (rest !== undefined && rest < e) e = rest;
    }
    return Math.abs(e) < 0.25 ? e : 0;
  };
  // Its outline as cut, flat (across, along): up the opening on its own
  // points, over the top on the edge it carries on with, down its far edge,
  // and back along the bottom's. Meshed to that shape, as fine as the rows:
  // a grid of columns square to the opening, drawn out to a steep top edge,
  // sheared its triangles 9 cm long near the neck point and they dipped
  // through the front (63-217 crossings at 0.1-0.18 m).
  const K = Math.max(2, Math.ceil(width / (0.5 * step)));
  const outs = Array.from({ length: K + 1 }, (_, k) => (width * k) / K);
  const top = outs.map((o) => [o, arcEnd + reach(1, o)] as [number, number]);
  const bottom = outs.map((o) => [o, -reach(0, o)] as [number, number]).reverse();
  const outlineEdges = [
    ...arcs.slice(0, -1).map((s0, i) => ({ id: `o${i}`, pts: [[0, s0], [0, arcs[i + 1]]] as [number, number][] })),
    { id: 'top', pts: top },
    { id: 'far', pts: [top[K], bottom[0]] as [number, number][] },
    { id: 'bottom', pts: bottom },
  ];
  const m = meshOutline(outlineEdges, step, Object.fromEntries(arcs.slice(0, -1).map((_, i) => [`o${i}`, 1])));
  // Wound as the grid was: clockwise across-then-along, its normal out from the front.
  const tris = m.tris.slice();
  for (let t = 0; t < tris.length; t += 3) {
    const [p0, p1, p2] = [m.uv[tris[t]], m.uv[tris[t + 1]], m.uv[tris[t + 2]]];
    if ((p1[0] - p0[0]) * (p2[1] - p0[1]) - (p1[1] - p0[1]) * (p2[0] - p0[0]) > 0) [tris[t + 1], tris[t + 2]] = [tris[t + 2], tris[t + 1]];
  }
  const runLocal = arcs.map((_, i) => (i < N - 1 ? m.edgeVerts[`o${i}`][0] : m.edgeVerts.top[0]));
  const runAtLocal = new Map(runLocal.map((l, i) => [l, i]));
  // On along the cloth from `from` the way `d0` goes, `len` metres, a step at a time.
  const walk = (from: V3, d0: V3, len: number) => {
    const k = Math.max(1, Math.ceil(len / step)), h = len / k;
    let prev = from, d = d0, got = nearestTack(from, underTris, x, normalOf, OFF, true, 0);
    for (let q = 0; q < k; q++) {
      got = nearestTack([prev[0] + d[0] * h, prev[1] + d[1] * h, prev[2] + d[2] * h], underTris, x, normalOf, OFF, true, 0);
      const here = onCloth(got.tack), went = sub(here, prev), nHere = unit(sub(got.at, here));
      d = Math.hypot(went[0], went[1], went[2]) > 0.5 * h ? tangent(unit(went), nHere) : tangent(d, nHere);
      prev = here;
    }
    return got;
  };
  const doneUpFrac = typeof fastened === 'boolean' ? (fastened ? 1 : 0) : Math.max(0, Math.min(1, fastened));
  const topLast = runAt(N - 1)[2] >= runAt(0)[2];
  const rowFastened = (s: number) =>
    doneUpFrac > 0 && (doneUpFrac >= 1 - 1e-9 || (topLast ? s / Math.max(1e-12, arcEnd) : (arcEnd - s) / Math.max(1e-12, arcEnd)) <= doneUpFrac + 1e-9);
  const tacks: AddOnTack[] = [], start: number[][] = [], stitches: { local: number; particle: number }[] = [];
  m.uv.forEach(([o, s], local) => {
    const i = runAtLocal.get(local);
    if (i !== undefined) {
      const p = over.particles[oLocal[i]];
      // Do not tack the stitched opening edge (`o = 0`) directly onto `under`'s raw boundary
      // edge: horizontal pull from `over` otherwise wrenches `under`'s boundary triangles over
      // themselves into a CCD/tack limit cycle; interior columns (`o > 0`) hold the lap flat.
      x[p] = edges[i].at.slice();
      stitches.push({ local, particle: p });
      start.push(edges[i].at);
      return;
    }
    let got: { tack: AddOnTack; at: V3 };
    if (s > arcEnd) { const from = colAt(N - 1, o); got = walk(from, unit(sub(from, colAt(N - 2, o))), s - arcEnd); }
    else if (s < 0) { const from = colAt(0, o); got = walk(from, unit(sub(from, colAt(1, o))), -s); }
    else {
      let k = 0;
      while (k < N - 2 && arcs[k + 1] < s) k++;
      const f = Math.max(0, Math.min(1, (s - arcs[k]) / Math.max(1e-12, arcs[k + 1] - arcs[k]))), A = colAt(k, o), B = colAt(k + 1, o);
      got = nearestTack(A.map((v, q) => v + (B[q] - v) * f), underTris, x, normalOf, OFF, true, 0);
    }
    got.tack.local = local;
    // Only tack from the button column outward (`o >= 0.35 * width`), keeping `under`'s raw
    // opening boundary triangles (`o < 0.35 * width`) free of sideways pull from `over`.
    if (rowFastened(s) && o >= 0.35 * width - 1e-9) tacks.push(got.tack);
    start.push(got.at);
  });
  // Wide stands over a curved front (e.g. a deep V neck's far corner over the
  // bust/armhole) can fold slightly over themselves where adjacent rows project
  // onto the front's boundary: untangle any crossings with the opening edge and
  // under-front triangles held fixed, and keep fastened tacks aligned.
  {
    const nV = start.length;
    const hostMap = new Map<number, number>();
    const T: number[] = tris.slice();
    for (let t = 0; t < underTris.length; t++) {
      const p = underTris[t];
      let h = hostMap.get(p);
      if (h === undefined) { h = nV + hostMap.size; hostMap.set(p, h); }
      T.push(h);
    }
    const nAll = nV + hostMap.size;
    const X = new Float64Array(3 * nAll), w = new Float64Array(nAll);
    for (let l = 0; l < nV; l++) {
      w[l] = runAtLocal.has(l) ? 0 : 1;
      X[3 * l] = start[l][0]; X[3 * l + 1] = start[l][1]; X[3 * l + 2] = start[l][2];
    }
    for (const [p, h] of hostMap) {
      X[3 * h] = x[p][0]; X[3 * h + 1] = x[p][1]; X[3 * h + 2] = x[p][2];
    }
    const um = untangleMesh(nAll, Int32Array.from(T), []);
    let cx = findCrossings(X, um);
    if (cx.length) {
      let bestC = cx.length;
      const bestX = X.slice(0, 3 * nV);
      // Build stand-local adjacency for unfolding self-crossing creases.
      const standNbr: Set<number>[] = Array.from({ length: nV }, () => new Set());
      for (let t = 0; t < tris.length; t += 3) {
        const a = tris[t], b = tris[t + 1], c = tris[t + 2];
        standNbr[a].add(b); standNbr[a].add(c);
        standNbr[b].add(a); standNbr[b].add(c);
        standNbr[c].add(a); standNbr[c].add(b);
      }
      const liftOverUnder = (verts: Iterable<number>, extra = 0.0015) => {
        for (const l of verts) {
          if (runAtLocal.has(l)) continue;
          const p = [X[3 * l], X[3 * l + 1], X[3 * l + 2]];
          const proj = nearestTack(p, underTris, x, normalOf, 0, true, 0);
          const on = onCloth(proj.tack);
          const nVec = unit([0, 1, 2].map((q) => proj.tack.bary[0] * normalOf(proj.tack.tri[0])[q] + proj.tack.bary[1] * normalOf(proj.tack.tri[1])[q] + proj.tack.bary[2] * normalOf(proj.tack.tri[2])[q]));
          const h = dot(sub(p, on), nVec);
          const need = Math.max(extra, OFF + 0.001 - h);
          X[3 * l] += nVec[0] * need;
          X[3 * l + 1] += nVec[1] * need;
          X[3 * l + 2] += nVec[2] * need;
        }
      };
      // Alternate unfolding self-crossing creases (Laplacian smoothing of offending
      // stand vertices) and lifting any vertices crossing the under front outward.
      for (let it = 0; it < 80 && cx.length; it++) {
        const selfVerts = new Set<number>();
        const underVerts = new Set<number>();
        for (const c of cx) {
          const i0 = T[3 * c.t], i1 = T[3 * c.t + 1], i2 = T[3 * c.t + 2];
          if (c.a >= nV || c.b >= nV || i0 >= nV || i1 >= nV || i2 >= nV) {
            for (const q of [c.a, c.b, i0, i1, i2]) if (q < nV && !runAtLocal.has(q)) underVerts.add(q);
          } else {
            for (const q of [c.a, c.b, i0, i1, i2]) if (q < nV && !runAtLocal.has(q)) selfVerts.add(q);
          }
        }
        if (selfVerts.size) {
          const smooth = new Set(selfVerts);
          if (it >= 10) {
            const rings = it >= 35 ? 2 : 1;
            for (let r = 0; r < rings; r++) for (const v of [...smooth]) for (const nb of standNbr[v]) if (!runAtLocal.has(nb)) smooth.add(nb);
          }
          const was = new Map([...smooth].map((v) => [v, [X[3 * v], X[3 * v + 1], X[3 * v + 2]]]));
          for (const v of smooth) {
            const nb = [...standNbr[v]];
            if (!nb.length) continue;
            let mx = 0, my = 0, mz = 0;
            for (const u of nb) {
              const p = was.get(u);
              mx += (p ? p[0] : X[3 * u]) / nb.length;
              my += (p ? p[1] : X[3 * u + 1]) / nb.length;
              mz += (p ? p[2] : X[3 * u + 2]) / nb.length;
            }
            const cur = was.get(v)!;
            X[3 * v] = 0.5 * cur[0] + 0.5 * mx;
            X[3 * v + 1] = 0.5 * cur[1] + 0.5 * my;
            X[3 * v + 2] = 0.5 * cur[2] + 0.5 * mz;
            // Keep smoothed vertex clear above the under front.
            const proj = nearestTack([X[3 * v], X[3 * v + 1], X[3 * v + 2]], underTris, x, normalOf, 0, true, 0);
            const on = onCloth(proj.tack);
            const nVec = unit([0, 1, 2].map((q) => proj.tack.bary[0] * normalOf(proj.tack.tri[0])[q] + proj.tack.bary[1] * normalOf(proj.tack.tri[1])[q] + proj.tack.bary[2] * normalOf(proj.tack.tri[2])[q]));
            const h = dot([X[3 * v] - on[0], X[3 * v + 1] - on[1], X[3 * v + 2] - on[2]], nVec);
            if (h < OFF) {
              X[3 * v] += nVec[0] * (OFF - h);
              X[3 * v + 1] += nVec[1] * (OFF - h);
              X[3 * v + 2] += nVec[2] * (OFF - h);
            }
          }
        }
        if (underVerts.size) liftOverUnder(underVerts);
        cx = findCrossings(X, um);
        if (cx.length < bestC) { bestC = cx.length; bestX.set(X.subarray(0, 3 * nV), 0); }
      }
      if (bestC > 0) {
        X.set(bestX, 0);
        cx = findCrossings(X, um);
        const dx = new Float64Array(3 * nAll), count = new Float64Array(nAll);
        const modes = [contourStep, regionStep, edgeStep];
        for (let it = 0, mode = 0; it < 120 && cx.length && mode < modes.length; it++) {
          if (!modes[mode](X, w, um, cx, 0.001, dx, count)) { mode++; continue; }
          for (let k = 0; k < 3 * nV; k++) X[k] += dx[k];
          cx = findCrossings(X, um);
          if (cx.length < bestC) { bestC = cx.length; bestX.set(X.subarray(0, 3 * nV), 0); }
        }
      }
      const tackByLocal = new Map(tacks.map((tk) => [tk.local, tk]));
      for (let l = 0; l < nV; l++) {
        if (runAtLocal.has(l)) continue;
        const p = [bestX[3 * l], bestX[3 * l + 1], bestX[3 * l + 2]];
        if (Math.hypot(p[0] - start[l][0], p[1] - start[l][1], p[2] - start[l][2]) < 1e-9) continue;
        start[l] = p;
        const tk = tackByLocal.get(l);
        if (tk) {
          const proj = nearestTack(p, underTris, x, normalOf, 0, true, 0);
          const on = onCloth(proj.tack);
          const nVec = unit([0, 1, 2].map((q) => proj.tack.bary[0] * normalOf(proj.tack.tri[0])[q] + proj.tack.bary[1] * normalOf(proj.tack.tri[1])[q] + proj.tack.bary[2] * normalOf(proj.tack.tri[2])[q]));
          tk.tri = proj.tack.tri;
          tk.bary = proj.tack.bary;
          tk.offset = Math.max(OFF, dot(sub(p, on), nVec));
        }
      }
    }
  }
  const outline = outlineEdges.flatMap((e) => m.edgeVerts[e.id].slice(0, -1));
  // The buttons and their holes down its middle, level with the opening's points that have one.
  const middle = (s: number) => {
    let best = 0, bd = Infinity;
    m.uv.forEach(([o, s1], l) => { const dd = Math.hypot(o - width / 2, s1 - s); if (dd < bd) { bd = dd; best = l; } });
    return best;
  };
  const trims: { trim: GarmentTrim; local: number }[] = [];
  run.forEach((g, i) => {
    if (!buttonAt.has(g)) return;
    const local = middle(arcs[i]);
    trims.push({ trim: { ...button, kind: 'buttonhole', size: (button.size ?? 0.012) * 1.15, rgba: undefined }, local }, { trim: button, local });
  });
  return { name, rgba: [0, 0, 0, 1], uv: m.uv.map((q) => [q[0], q[1]]), tris, outline, start, tacks, trims, stitches };
}

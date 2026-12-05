/**
 * A cloth body as the cloth solver takes it (xpbd.ts): particles where the
 * cloth starts, with the fabric's mass; the lengths it rests at, measured on
 * the flat cloth it was cut from; and what joins it (stitches) and holds it
 * (ties). From either of the two ways cloth is made:
 *
 *  - a garment modelled in 3D (cloth.garment): its shell's points are the
 *    particles, so its seams are points the panels share and it is sewn from
 *    the start; rest lengths and the flat it bends back to come from its
 *    flattened pieces.
 *  - pattern pieces (cloth.pieces): placed where they start, sewn by stitches
 *    that close over the sew time, tied to bodies (a sail to its posts).
 *
 * Positions in the world frame (the node's transform applied), Z-up, metres.
 */

import { assertClothSpec } from './clothValidate';
import { garmentNameWarnings, linePicks, pieceNamePicks } from './clothNames';
import * as THREE from 'three';
import type { BodyFormMeasurements, ClothMaterial, ClothPatternPrint, ClothPlacement, FabricName, InterfacingKind, GarmentAttachment, GarmentBelt, GarmentDraft, GarmentPieceFabric, GarmentTrim } from '../../types/cloth';
import type { SceneNode } from '../../types/scene';
import { chain, clothBendRigidity, DEFAULT_CLOTH_SPACING, DEFAULT_SEW_TIME, fabricMaterial, meshCloth, resolveClothMaterial, wrapSpiralStep } from './clothMesh';
import { buildSdf, closestOnTri } from './clothColliders';
import { findCrossings, untangleMesh } from './clothUntangle';
import type { ContactOut, SdfGrid } from './clothShapes';
import { anisotropicEdgeScale, specFabric } from './clothFabrics';
export { anisotropicEdgeScale };
import { clothLayerGap } from './clothSelf';
import { LAYER_GAP, necklineCentreSlope, restOff } from './garmentPlan';
import { garmentShell, type GarmentShell } from './garmentShell';
import { doneUp } from './fastening';
import { flattenPanel, mirrorFlat, symmetricFlat, type FlatPiece, type FlattenEaseEntry, type FlattenTask } from './garmentFlatten';
import { mirrorRemeshedPanel, remeshFlatPanel, type RemeshedPanel } from './sleeveRemesh';
import { mirrorPanels } from './shellMirror';
import { meshSpacing, spreadOver, spreadPanel } from './garmentSpread';
import { addRod, rodLines, type RodConstraints } from './clothRods';
import { BOARD_STIFFNESS, type Board } from './clothBoards';
import { garmentFabricName, garmentForm, garmentInterfacing, garmentSettings, interfacingOf, LINING_DEFAULTS, LINING_SHADE, liningSettings, quiltingSettings, type GarmentPieceRole } from './garments';
import { fused, lined } from './clothFabricData';
import { bodyFormGeoms, bodyFormProfile, bodyFormSection, bodyLandmarks, clampBodyForm } from './bodyForm';
import { beltPaths, beltPieces, LAP_OFF, locateFlat, nearestTack, pocketPieces, standPiece, type AddOnPiece, type HostPanel } from './garmentAddOns';
import { attachedPieces, stackLayerOffset } from './garmentAttached';
import { motifPieces, pieceMotifPieces, scatterTrimsOnPanels } from './garmentMotifs';
import { resolveGarmentHeight, resolveGarmentHeightRange } from './garmentPoint';
import { panelQuilted, quiltProfile, quiltStitchTrims, quiltVertexHeights } from './garmentQuilting';
import { strapPieces } from './garmentStraps';
import { cordPieces } from './garmentCords';
import { insertPieces } from './garmentInserts';
import { type FitLimbs } from './attachedFit';
import { formLimbs, LIMB_NAMES, type LimbName } from './formLimbs';
import { curlRound } from './pieceCurl';
import { collarPieces, lapelPieces } from './garmentCollars';
import { fullSides, panelEdgeEase } from './garmentFullness';
import { openWedges, pieceWedges } from './openWedges';
import { cutEdges, type FlatEdge } from './patternEdges';
import { outlineEditsFor, warpPiece } from './pieceOutline';
import { sculptField } from './garmentSculpt';
import { sculptWorn, wornSamples } from './wornShape';
import { linesOnAttached, traceLineOnMesh } from './attachedCurves';
import { draftLines } from './garmentCurves';
import { resolveGarmentPoint, resolveWornPoints } from './garmentPoint';
import { attachedLiningPieces, liningPieces, liningRoom, liningStart, type AttachedLiningHost } from './garmentLining';
import { clothMemoised } from './clothMemo';

/** A piece as it is cut: its points flat, metres, v up the body; its outline in order round it; how much it had to stretch to lie flat; its trims, by point. */
export interface FlatPattern {
  uv: [number, number][];
  outline: number[];
  strain95: number;
  marks?: ClothTrim[];
  /** Boning channels: runs of its points (local indices). */
  lines?: number[][];
  /** Double-ended darts inside its outline: loops of its points (local indices). */
  darts?: number[][];
  /** Each point's shell point, or -1 for one of its own: points with the same id on two pieces are sewn together. */
  ids?: number[];
  /** Each outline edge (outline[k] to outline[k + 1]): the line it lies on and what it is sewn to. */
  edges?: FlatEdge[];
  /** The piece this one is the exact mirror image of, flat (a garment the same either side: shellMirror), by its name: left and right of a pair. */
  mirror?: string;
  /** What in the draft made it, for a piece sewn on (AddOnPiece.source): what detaching it takes off the draft. */
  source?: string;
  /** Pieces sewn on that are cut in one with it (a lapel with its front): each one's points and outline (local indices), and what made it. */
  parts?: { name: string; source: string; points: number[]; outline: number[]; /** The panel's point count before it: its points from here on are its own. */ from: number }[];
  /** Grain angle in degrees relative to +v (0 = straight/warp, 90 = cross-grain, 45 = true bias). */
  grain?: number;
  /** Interior cutout holes, each a closed loop of local vertex indices. */
  holes?: number[][];
}

/** A stud, button, bead or zipper tooth riding on one of a group's points (its local index), `size` across. */
export interface ClothTrim {
  kind: GarmentTrim['kind'];
  particle: number;
  size: number;
  height?: number;
  rgba: number[];
  /** Between `particle` and this one, `t` of the way (finer than the cloth's points). */
  toward?: number;
  t?: number;
  /** Optional barycentric placement inside a local triangle `[a, b, c]` with weights `[w0, w1, w2]`. */
  tri?: [number, number, number];
  bary?: [number, number, number];
  /** Set off across its line, metres. */
  offset?: number;
  /** Its run along a line, in order (a zip's tape is drawn through one), and whether it ends one (where a zip's slider sits). */
  run?: number;
  end?: boolean;
  /** A zip's tooth: which of the garment's trims it is (ClothModel.zips) and how far up its run, 0 to 1 from the bottom; the slider rides to the top tooth done up. */
  zip?: { trim: number; at: number };
  /** Drawn on the cloth's back face (the way its normal points is not its outside here). */
  flip?: boolean;
}

/**
 * A zip along an opening, done up and undone as the scene runs: the two
 * sides' particles at each point of its run (`pairs`, two a pair), how far up
 * the run each is (0 to 1 from the bottom, rising), each pair's sew time as
 * built, and how far it is done up. A pair is held shut where its place is at
 * or below `fastened`; the slider sits there.
 */
export interface ClothZip {
  /** Its index in the garment's trims. */
  trim: number;
  pairs: number[];
  at: number[];
  sew: number[];
  fastened: number;
}

const TRIM_DEFAULTS: Record<GarmentTrim['kind'], { size: number; spacing: number; rgba: number[] }> = {
  stud: { size: 0.008, spacing: 0.02, rgba: [0.82, 0.82, 0.85, 1] },
  spike: { size: 0.012, spacing: 0.028, rgba: [0.86, 0.88, 0.92, 1] },
  safetyPin: { size: 0.028, spacing: 0.05, rgba: [0.85, 0.87, 0.9, 1] },
  button: { size: 0.012, spacing: 0.08, rgba: [0.12, 0.1, 0.08, 1] },
  buttonhole: { size: 0.014, spacing: 0.08, rgba: [0.18, 0.16, 0.15, 1] },
  bead: { size: 0.006, spacing: 0.009, rgba: [0.9, 0.84, 0.45, 1] },
  zipper: { size: 0.004, spacing: 0.005, rgba: [0.8, 0.8, 0.84, 1] },
  buckle: { size: 0.038, spacing: 1, rgba: [0.82, 0.78, 0.65, 1] },
  // Topstitching: a dash of thread `size` long every `spacing`.
  stitch: { size: 0.0032, spacing: 0.0048, rgba: [0.86, 0.68, 0.32, 1] },
  sequin: { size: 0.006, spacing: 0.009, rgba: [0.95, 0.85, 0.35, 1] },
  rhinestone: { size: 0.005, spacing: 0.012, rgba: [0.94, 0.96, 1.0, 1] },
  pearl: { size: 0.007, spacing: 0.014, rgba: [0.96, 0.94, 0.9, 1] },
  eyelet: { size: 0.009, spacing: 0.03, rgba: [0.78, 0.74, 0.62, 1] },
  hook: { size: 0.012, spacing: 0.04, rgba: [0.76, 0.76, 0.8, 1] },
  pompom: { size: 0.02, spacing: 0.035, rgba: [0.92, 0.88, 0.82, 1] },
  tassel: { size: 0.028, spacing: 0.035, rgba: [0.85, 0.72, 0.35, 1] },
  piping: { size: 0.0045, spacing: 0.005, rgba: [0.18, 0.18, 0.2, 1] },
  ribbon: { size: 0.018, spacing: 0.08, rgba: [0.78, 0.18, 0.25, 1] },
};

/**
 * An elastic's relaxed length over the edge it gathers, and its E*A (N), unless
 * given. Soft by default: much stiffer gathers a mesh this fine into a
 * one-triangle sawtooth rather than soft folds.
 */
const ELASTIC_RATIO = 0.75, ELASTIC_STIFFNESS = 12;

/** Chains matching named segments (`cuff` matches `cuffL` and `cuffR`; `top`/`waist` match top openings) into ordered vertex runs. */
export function chainLineRuns(lines: { name: string; path: number[] }[], along: string): { run: number[]; closed: boolean }[] {
  const next = new Map<number, number[]>();
  for (const l of lines) {
    if (!linePicks(l.name, along)) continue;
    const [a, b] = l.path;
    (next.get(a) ?? next.set(a, []).get(a)!).push(b);
    (next.get(b) ?? next.set(b, []).get(b)!).push(a);
  }
  const seen = new Set<number>();
  const starts = [...next.keys()].sort((a, b) => (next.get(a)!.length - next.get(b)!.length));
  const out: { run: number[]; closed: boolean }[] = [];
  for (const start of starts) {
    if (seen.has(start)) continue;
    const run = [start];
    seen.add(start);
    for (let cur = start; ;) {
      const n = (next.get(cur) ?? []).find((q) => !seen.has(q));
      if (n === undefined) break;
      seen.add(n); run.push(n); cur = n;
    }
    const closed = run.length > 2 && (next.get(run[run.length - 1]) ?? []).includes(start);
    out.push({ run, closed });
  }
  return out;
}

/**
 * Orients a vertex run consistently with `orientRun` (closed: front middle -> +x;
 * open: toward +x, or down if more vertical) and samples its vertices with
 * normalized arc-length fractions `u` in `[0, 1]` over optional `span`.
 */
export function sampleLineRun(
  run: number[],
  closed: boolean,
  pos: (p: number) => [number, number, number],
  span?: [number, number],
): { particle: number; u: number }[] {
  if (run.length === 0) return [];
  if (run.length === 1) return [{ particle: run[0], u: 0 }];
  let ord: number[];
  if (closed) {
    let cx = 0, cy = 0, total = 0;
    for (let k = 0; k < run.length; k++) {
      const a = pos(run[k]), b = pos(run[(k + 1) % run.length]);
      const l = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
      cx += ((a[0] + b[0]) / 2) * l; cy += ((a[1] + b[1]) / 2) * l;
      total += l;
    }
    const inv = total > 1e-12 ? 1 / total : 1;
    cx *= inv; cy *= inv;
    const turn = (i: number) => { const p = pos(i); return Math.atan2(p[0] - cx, -(p[1] - cy)); };
    let k0 = 0;
    for (let k = 1; k < run.length; k++) if (Math.abs(turn(run[k])) < Math.abs(turn(run[k0]))) k0 = k;
    const r = [...run.slice(k0), ...run.slice(0, k0)];
    const ahead = r.findIndex((i, k) => k > 0 && Math.abs(turn(i)) > 0.2);
    ord = ahead > 0 && turn(r[ahead]) < 0 ? [r[0], ...r.slice(1).reverse()] : r;
  } else {
    const a = pos(run[0]), b = pos(run[run.length - 1]);
    const across = b[0] - a[0], down = a[2] - b[2];
    const forward = Math.abs(across) >= Math.abs(down) ? across > 0 : down > 0;
    ord = forward ? run : [...run].reverse();
  }
  const ids = closed ? [...ord, ord[0]] : ord;
  const cum = [0];
  for (let k = 1; k < ids.length; k++) {
    const a = pos(ids[k - 1]), b = pos(ids[k]);
    cum.push(cum[k - 1] + Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]));
  }
  const total = cum[cum.length - 1];
  const frac = ord.map((_, k) => (total > 1e-12 ? cum[k] / total : k / Math.max(1, ord.length - 1)));
  if (!span) return ord.map((particle, k) => ({ particle, u: frac[k] }));
  const [s0, s1] = span;
  if (closed) {
    if (s1 - s0 >= 1 - 1e-9) return ord.map((particle, k) => ({ particle, u: frac[k] }));
    const a = ((s0 % 1) + 1) % 1, b = ((s1 % 1) + 1) % 1;
    const len = b > a ? b - a : (1 - a) + b;
    const picked: { particle: number; u: number }[] = [];
    for (let k = 0; k < ord.length; k++) {
      const rel = (((frac[k] - a) % 1) + 1) % 1;
      if (rel <= len + 1e-9) picked.push({ particle: ord[k], u: len > 1e-12 ? Math.min(1, rel / len) : 0 });
    }
    picked.sort((p, q) => p.u - q.u);
    if (picked.length > 0) return picked;
    const mid = (((a + len / 2) % 1) + 1) % 1;
    let best = 0, bd = Infinity;
    for (let k = 0; k < ord.length; k++) {
      const d0 = Math.abs(frac[k] - mid), d = Math.min(d0, 1 - d0);
      if (d < bd) { bd = d; best = k; }
    }
    return [{ particle: ord[best], u: 0.5 }];
  }
  const rev = s0 > s1;
  const lo = Math.max(0, Math.min(1, Math.min(s0, s1)));
  const hi = Math.max(0, Math.min(1, Math.max(s0, s1)));
  const len = hi - lo;
  const picked: { particle: number; u: number }[] = [];
  for (let k = 0; k < ord.length; k++) {
    if (frac[k] >= lo - 1e-9 && frac[k] <= hi + 1e-9) {
      const u0 = len > 1e-12 ? Math.max(0, Math.min(1, (frac[k] - lo) / len)) : 0;
      picked.push({ particle: ord[k], u: rev ? 1 - u0 : u0 });
    }
  }
  if (rev) picked.reverse();
  if (picked.length > 0) return picked;
  const mid = (lo + hi) / 2;
  let best = 0, bd = Infinity;
  for (let k = 0; k < ord.length; k++) {
    const d = Math.abs(frac[k] - mid);
    if (d < bd) { bd = d; best = k; }
  }
  return [{ particle: ord[best], u: 0.5 }];
}

/** A trim placed on a line: at `point`, or `t` of the way on to `toward`; its row's offset, its run, and whether it ends it. */
/** How far apart the two sides of an opening start where it is not done up, metres. */
const OPEN_GAP = 0.001;

interface TrimPlace { trim: GarmentTrim; point: number; toward?: number; t?: number; offset: number; run: number; end: boolean; /** Done up (a fastening's part of the run below how far it is fastened). */ closed: boolean; /** How far up its run, 0 to 1 from the bottom (a fastening's). */ along?: number; /** A point of the cloth on its side of its line (a seam's two panels both hold the line): drawn on the panel that holds it. */ sideOf?: number }

/**
 * Where a garment's trims sit: the lines named (`cuff` takes both cuffs)
 * chained into runs, and along each one every `spacing`, exactly there,
 * between the run's points (teeth and stitches far finer than the cloth's
 * points); a row of them at each of its offsets across the line. A fastened
 * zip's run ends at its top, where its slider is. Shell point indices.
 */
function trimPoints(points: number[][], lines: { name: string; path: number[] }[], trims: GarmentTrim[], tris: number[] = [], form?: BodyFormMeasurements): TrimPlace[] {
  let trimRuns = 0;
  const out: TrimPlace[] = [];
  // Which side of a run the cloth is on (an edge's one side; a seam's, one of
  // them, the same all along): an offset is into it. Left going along the
  // line instead, a hem's topstitching came out in the air past its edge.
  const n = points.length, opposite = new Map<number, number>(), across = new Map<number, [number, number][]>();
  for (let t = 0; t < tris.length; t += 3) for (let e = 0; e < 3; e++) {
    const a = tris[t + e], b = tris[t + ((e + 1) % 3)], o = tris[t + ((e + 2) % 3)];
    opposite.set(a * n + b, o); opposite.set(b * n + a, o);
    const key = Math.min(a, b) * n + Math.max(a, b);
    (across.get(key) ?? across.set(key, []).get(key)!).push([o, t]);
  }
  // The cloth's point across edge a-b on the side `sign` (left going a to b, by the cloth's normal, as intoCloth reads it).
  const sideAt = (a: number, b: number, sign: number) => {
    const os = across.get(Math.min(a, b) * n + Math.max(a, b)) ?? [];
    if (os.length < 2) return os[0]?.[0];
    const pa = points[a], ab = [0, 1, 2].map((c) => points[b][c] - pa[c]);
    for (const [o, t0] of os) {
      const ao = [0, 1, 2].map((c) => points[o][c] - pa[c]);
      const [q0, q1, q2] = [points[tris[t0]], points[tris[t0 + 1]], points[tris[t0 + 2]]];
      const u = [0, 1, 2].map((c) => q1[c] - q0[c]), v = [0, 1, 2].map((c) => q2[c] - q0[c]);
      const nrm = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
      const sd = [nrm[1] * ab[2] - nrm[2] * ab[1], nrm[2] * ab[0] - nrm[0] * ab[2], nrm[0] * ab[1] - nrm[1] * ab[0]];
      if ((sd[0] * ao[0] + sd[1] * ao[1] + sd[2] * ao[2] >= 0 ? 1 : -1) === sign) return o;
    }
    return os[0][0];
  };
  const intoCloth = (run: number[]) => {
    for (let k = 1; k < run.length; k++) {
      const a = run[k - 1], b = run[k], o = opposite.get(a * n + b);
      if (o === undefined) continue;
      const pa = points[a], ab = [0, 1, 2].map((c) => points[b][c] - pa[c]), ao = [0, 1, 2].map((c) => points[o][c] - pa[c]);
      // The triangle's own normal, wound outward, as the cloth's normal is drawn.
      const os = across.get(Math.min(a, b) * n + Math.max(a, b));
      const t0 = os?.find((x) => x[0] === o)?.[1] ?? -1;
      if (t0 < 0) continue;
      const [q0, q1, q2] = [points[tris[t0]], points[tris[t0 + 1]], points[tris[t0 + 2]]];
      const u = [0, 1, 2].map((c) => q1[c] - q0[c]), v = [0, 1, 2].map((c) => q2[c] - q0[c]);
      const nrm = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
      const side = [nrm[1] * ab[2] - nrm[2] * ab[1], nrm[2] * ab[0] - nrm[0] * ab[2], nrm[0] * ab[1] - nrm[1] * ab[0]];
      return side[0] * ao[0] + side[1] * ao[1] + side[2] * ao[2] >= 0 ? 1 : -1;
    }
    return 1;
  };
  for (const trim of trims) {
    // One at a point: on the garment's point nearest it (a line drawn there
    // for it crossed a seam, and each side of the seam had one).
    if (trim.at) {
      const at = resolveGarmentPoint(trim.at, form);
      let best = -1, bd = Infinity;
      points.forEach((q, i) => { const d = (q[0] - at[0]) ** 2 + (q[1] - at[1]) ** 2 + (q[2] - at[2]) ** 2; if (d < bd) { bd = d; best = i; } });
      if (best >= 0) out.push({ trim, point: best, toward: best, t: 0, offset: 0, run: trimRuns++, end: false, closed: true });
      continue;
    }
    if (!trim.along) continue;
    const spacing = trim.spacing ?? TRIM_DEFAULTS[trim.kind].spacing;
    const offsets = Array.isArray(trim.offset) ? trim.offset : [trim.offset ?? 0];
    chainLineRuns(lines, trim.along).forEach(({ run }, side) => {
      const at = [0];
      for (let k = 1; k < run.length; k++) { const a = points[run[k - 1]], b = points[run[k]]; at.push(at[k - 1] + Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2])); }
      const total = at[at.length - 1];
      const count = total > 0 ? Math.max(1, Math.floor(total / spacing)) : 0;
      // Its slider at the top of the run.
      const topLast = points[run[run.length - 1]][2] >= points[run[0]][2], into = intoCloth(run);
      for (const offset0 of offsets) {
        const offset = offset0 * into;
        const id = trimRuns++;
        // A zip's two sides interlock: the second's teeth half a tooth along from the first's.
        const wants = Array.from({ length: count }, (_, j) => (total - (count - 1) * spacing) / 2 + j * spacing + (trim.kind === 'zipper' && side % 2 ? spacing / 2 : 0));
        // Done up from the bottom as far as it is fastened; a zip's slider at
        // the top of that, or at its bottom when it is all undone (where it is
        // taken hold of to do it up).
        const up = doneUp(trim), along = wants.map((w) => (topLast ? w / total : 1 - w / total)), closed = along.map((a) => a <= up + 1e-9);
        const shut = closed.flatMap((c, j) => (c ? [j] : []));
        const slider = trim.kind !== 'zipper' || !count ? -1 : shut.length ? (topLast ? shut[shut.length - 1] : shut[0]) : topLast ? 0 : count - 1;
        wants.forEach((want, j) => {
          let k = 1;
          while (k < run.length - 1 && at[k] < want) k++;
          const seg = at[k] - at[k - 1], t = seg > 0 ? Math.max(0, Math.min(1, (want - at[k - 1]) / seg)) : 0;
          // Topstitching on the panel it is stitched through: along a seam,
          // drawn on both panels, each run showed twice, a little out of line (speckled).
          const sideOf = trim.kind === 'stitch' ? sideAt(run[k - 1], run[k], (offset0 ? Math.sign(offset0) : 1) * into) : undefined;
          out.push({ trim, point: run[k - 1], toward: run[k], t, offset, run: id, end: j === slider, closed: closed[j], along: along[j], ...(sideOf !== undefined ? { sideOf } : {}) });
        });
      }
    });
  }
  return out;
}

/** A placed trim as drawn, its points by `localOf` (null where one of them is not on the piece). */
function placedTrim(pl: TrimPlace, localOf: (g: number) => number | undefined, kind = pl.trim.kind, size = pl.trim.size ?? TRIM_DEFAULTS[pl.trim.kind].size, rgba = pl.trim.rgba ?? TRIM_DEFAULTS[pl.trim.kind].rgba): ClothTrim | null {
  const particle = localOf(pl.point);
  if (particle === undefined) return null;
  const toward = pl.toward === undefined ? undefined : localOf(pl.toward);
  return { kind, particle, size, ...(kind === pl.trim.kind && pl.trim.height !== undefined ? { height: pl.trim.height } : {}), rgba, ...(toward !== undefined && pl.t ? { toward, t: pl.t } : {}), ...(pl.offset ? { offset: pl.offset } : {}), run: pl.run, ...(pl.end ? { end: true } : {}) };
}


/** How far off the form a garment's pieces are laid out, metres. */
const PIECE_STAND_OFF = 0.18;

export interface ClothRenderGroup {
  /** `<body>__<piece>`, as the viewport names a cloth piece. */
  name: string;
  rgba: number[];
  /**
   * Its colour as a shade of the garment's (rgba is the garment's times
   * this: a back panel's 0.85); unset where it has a colour of its own. What
   * a recolour carries the cloth over by.
   */
  tint?: number;
  /** The fabric by name (a scene fabric's own name, for the pattern and yardage), for how it is drawn. */
  material: FabricName;
  /** A piece of its lining, or a facing (garmentLining). */
  role?: GarmentPieceRole;
  /** Fused to this interfacing (GarmentDraft.interfacing): cut in it too. */
  interfacing?: InterfacingKind;
  /** The piece flat, for a garment cut from a modelled shell. */
  flat?: FlatPattern;
  /** Studs, buttons, buttonholes, beads, zipper teeth on its points. */
  trims?: ClothTrim[];
  /** Printed SVG pattern on this group. */
  pattern?: ClothPatternPrint;
  /** Particle drawn at each of the group's vertices. */
  particles: number[];
  /** Triangles, as indices into `particles`. */
  tris: number[];
}

export interface ClothTieSpec {
  name: string;
  particle: number;
  /** Body it is tied to (its MuJoCo name), or null for the world. */
  body: string | null;
  /** Another cloth (its node's name) it is sewn to instead, at that cloth's nearest point (or along `toLine`). */
  cloth: string | null;
  /** Where the point goes, in that body's frame; null to hold it where it starts. */
  anchor: number[] | null;
  /** Named line on `cloth` to sew onto (matched via `linePicks`). */
  toLine?: string;
  /** Optional `[from, to]` fraction `0..1` along `toLine`. */
  toSpan?: [number, number];
  /** Explicit pairing direction reversal along `toLine` (auto-oriented when unset). */
  reverse?: boolean;
  /** Shared group key for particles belonging to one named-line tie run. */
  lineGroup?: string;
  /** Normalized arc-length fraction `0..1` of this particle along its source line/span. */
  lineFraction?: number;
  /** True when the source line run is a full closed loop (no partial span). */
  lineClosed?: boolean;
}

export interface ClothTack {
  particle: number;
  tri: [number, number, number];
  bary: [number, number, number];
  offset: number;
  /** Free to lift further off than `offset` (held from sliding along the triangle, and from sinking under it); else held at it. */
  lift?: boolean;
}

export interface ClothModel {
  name: string;
  /** What in its spec names nothing in it (a line, a panel, a piece): ignored, and said so. */
  warnings?: string[];
  /** Particles that start lifted off what they hang on, let fall into place before the cloth is first drawn. */
  drop?: number[];
  /** Particles drawn to places (world) before the cloth is first drawn, then let go: its arrangement (ClothSpec.arrange). */
  pulls?: { particle: number; to: number[]; via?: number[][] }[];
  material: ClothMaterial;
  /** Worn over every concentric cloth of a lower layer on the same form/part (clothLayers). */
  layer: number;
  /** Body form this cloth is fitted to (or tied onto), if any, for concentric layer pairing. */
  fitTo?: string;
  /** True for an unfitted garment (`garment` with no `fitTo`), which falls loose rather than concentric on a form. */
  loose?: boolean;
  /** Body parts covered by a modelled garment (`skin`, `head`, `armL`, ...), so disjoint parts do not nest as layers. */
  parts?: string[];
  /** True when a sleeved garment was drafted at `DRAFT_ELBOW` (15°) and needs kinematic elbow bending in `ClothSim`. */
  draftedAtElbow?: boolean;
  /** Whether its triangles all face out (a garment modelled round a body), so its outside is known. */
  outward: boolean;
  /** Whether it is kept off itself and the other cloth of its layer (clothSelf); default true. */
  selfCollide?: boolean;
  sewTime: number;
  x0: Float64Array;
  invMass: Float64Array;
  /** Every triangle, by particle, for the wind and layer contacts. */
  tris: number[];
  /** Index in `tris` where tacked overlay triangles (pockets, belts, belt loops) begin. */
  overlayTrisStart?: number;
  /** Per-particle damping override when pieces differ from `material.damping`. */
  particleDamping?: Float64Array;
  /** Laid out apart as cut pieces to be sewn up (layout 'pieces'): every piece moves while it is sewn, none held to be sewn onto. */
  laidOut?: boolean;
  /** Pairs of particles and the length between them on the flat cloth. */
  edges: number[];
  edgeRest: number[];
  /** Each edge's stretch stiffness over the material's (a stiffened piece's, say). */
  edgeStiffness?: number[];
  /** Minimum length before an edge resists compression (smaller than `edgeRest` along an embedded elastic). */
  edgeMin?: number[];
  /** Embedded elastic bands: pairs of particles, their relaxed lengths, their flat lengths, and their compliances (m/N). */
  elastics?: number[];
  elasticRest?: number[];
  elasticFlat?: number[];
  elasticAlpha?: number[];
  /**
   * Bending, as XPBD dihedral-angle stencils: per interior edge its two ends
   * and the two points opposite, four particles; the two triangles' combined
   * area; the shared edge's rest length; and the signed rest dihedral angle
   * (radians, in (-pi, pi], 0 when flat).
   */
  bends: number[];
  bendWeights: number[];
  bendArea: number[];
  /** Rest length of each bend stencil's shared edge (m), for exact dihedral compliance A / (3 B L^2). */
  bendEdgeLen?: number[];
  /** Signed rest dihedral angle (rad) each stencil rests at: 0 within a flat piece; across a seam or pressed fold, as modelled. */
  bendRest: number[];
  /** Sign (-1, 0, or 1) of each non-zero rest dihedral angle. */
  bendSign?: number[];
  /** Each stencil's bending stiffness over the material's. */
  bendStiffness?: number[];
  /** Pairs of particles two edges apart, and their flat distance: the most they may stretch to. */
  limits: number[];
  limitRest: number[];
  /** Pairs of particles sewn together, closing over the sew time. */
  stitches: number[];
  stitchSew?: number[];
  /** Zips, held shut below their sliders (their pairs are not among the stitches). */
  zips?: ClothZip[];
  /** Boning (clothRods). */
  rods?: RodConstraints;
  /** Pieces stiff enough to keep their shape, held rigid in their plane (clothBoards): particles, flat pattern, local triangles. */
  boards?: Board[];
  /** Surface tacks holding overlay pieces (pockets, belts, belt loops) at a clean normal offset outside a garment triangle. */
  tacks?: ClothTack[];
  ties: ClothTieSpec[];
  /** A garment's named lines as worn (its edges, seams and marked lines), each a segment of two of its first particles. */
  lines?: { name: string; path: number[] }[];
  groups: ClothRenderGroup[];
}

/** A triangle's unit normal, by its points' positions. */
function triNormal(x: number[][], [a, b, c]: number[]): number[] {
  const u = [x[b][0] - x[a][0], x[b][1] - x[a][1], x[b][2] - x[a][2]], v = [x[c][0] - x[a][0], x[c][1] - x[a][1], x[c][2] - x[a][2]];
  const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]], l = Math.hypot(n[0], n[1], n[2]) || 1;
  return [n[0] / l, n[1] / l, n[2] / l];
}

/** Each point's outward normal: its triangles' (wound outward), area-weighted, turned as `world` turns. */
function vertexNormals(points: number[][], tris: number[], world: THREE.Matrix4): number[][] {
  const n = points.map(() => [0, 0, 0]);
  for (let t = 0; t < tris.length; t += 3) {
    const [a, b, c] = [tris[t], tris[t + 1], tris[t + 2]];
    const u = [points[b][0] - points[a][0], points[b][1] - points[a][1], points[b][2] - points[a][2]], v = [points[c][0] - points[a][0], points[c][1] - points[a][1], points[c][2] - points[a][2]];
    const f = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    for (const i of [a, b, c]) for (let k = 0; k < 3; k++) n[i][k] += f[k];
  }
  const nm = new THREE.Matrix3().getNormalMatrix(world), w = new THREE.Vector3();
  return n.map((q) => { w.set(q[0], q[1], q[2]).applyMatrix3(nm).normalize(); return [w.x, w.y, w.z]; });
}

export const shade = (c: number[], k: number) => [c[0] * k, c[1] * k, c[2] * k, c[3] ?? 1];

/** Pairs of edges into a map keyed by particle pair, averaging lengths seen more than once. */
class EdgeSet {
  private map = new Map<string, { a: number; b: number; sum: number; n: number; minRatio: number; scale: number }>();
  /** `scale`: stiffness over the material's (the stiffest of an edge's pieces wins). */
  add(a: number, b: number, len: number, scale = 1) {
    if (a === b) return;
    const key = a < b ? `${a},${b}` : `${b},${a}`;
    const e = this.map.get(key);
    if (e) { e.sum += len; e.n++; e.scale = Math.max(e.scale, scale); } else this.map.set(key, { a, b, sum: len, n: 1, minRatio: 1, scale });
  }
  scales(): number[] { return [...this.map.values()].map((e) => e.scale); }
  getLen(a: number, b: number): number | undefined {
    const key = a < b ? `${a},${b}` : `${b},${a}`;
    const e = this.map.get(key);
    return e ? e.sum / e.n : undefined;
  }
  setMinRatio(a: number, b: number, ratio: number) {
    if (a === b) return;
    const key = a < b ? `${a},${b}` : `${b},${a}`;
    const e = this.map.get(key);
    if (e) e.minRatio = Math.min(e.minRatio, ratio);
  }
  flat(): [number[], number[], number[]] {
    const pairs: number[] = [], rest: number[] = [], minRest: number[] = [];
    for (const e of this.map.values()) {
      const r = e.sum / e.n;
      pairs.push(e.a, e.b);
      rest.push(r);
      minRest.push(r * e.minRatio);
    }
    return [pairs, rest, minRest];
  }
}

/** Each point to every point two edges from it in the same flat layout, at their flat distance (relaxed along softer anisotropic directions, or lofted for quilting). */
function addLimits(tris: number[], uv: number[][], particleOf: (local: number) => number, out: EdgeSet, pm?: Pick<ClothMaterial, 'weftScale' | 'biasScale' | 'give'>, grainDeg = 0, loft?: number[]) {
  const nbr = new Map<number, Set<number>>();
  for (let t = 0; t < tris.length; t += 3) for (let e = 0; e < 3; e++) {
    const a = tris[t + e], b = tris[t + ((e + 1) % 3)];
    (nbr.get(a) ?? nbr.set(a, new Set()).get(a)!).add(b);
    (nbr.get(b) ?? nbr.set(b, new Set()).get(b)!).add(a);
  }
  const RINGS = 2;
  for (const a of nbr.keys()) {
    const seen = new Set<number>([a]);
    let frontier = [a];
    for (let ring = 1; ring <= RINGS; ring++) {
      const next: number[] = [];
      for (const b of frontier) for (const c of nbr.get(b) ?? []) if (!seen.has(c)) { seen.add(c); next.push(c); }
      if (ring >= 2) for (const c of next) if (c > a) {
        const du = uv[a][0] - uv[c][0], dv = uv[a][1] - uv[c][1], dh = loft ? loft[a] - loft[c] : 0;
        const aniso = pm ? anisotropicEdgeScale(pm, du, dv, grainDeg) : 1;
        const give = pm?.give ?? 0;
        const isAniso = pm !== undefined && (pm.weftScale !== undefined || pm.biasScale !== undefined);
        const limitScale = give <= 0.04
          ? (aniso < 1 ? 1 + Math.min(0.25, give * (1 - aniso)) : 1)
          : !isAniso
            ? 1 + Math.min(0.6, give * 0.5)
            : aniso < 1
              ? 1 + Math.min(0.6, give * Math.max(0.5 * (1 - aniso) + 0.25, 1 - aniso))
              : 1 + Math.min(0.25, Math.max(0, give - 0.05) * 0.25);
        out.add(particleOf(a), particleOf(c), Math.hypot(du, dv, dh) * limitScale);
      }
      frontier = next;
    }
  }
}

/** Bending stencils, one per edge two triangles of the same flat layout share. */
class BendSet {
  quads: number[] = []; weights: number[] = []; area: number[] = []; edgeLen: number[] = []; rest: number[] = []; sign: number[] = [];
  /** Each stencil's stiffness over the material's. */
  scale: number[] = [];
}
/** `rest`: where each point rests in 3D, if not flat (a pressed piece rests as it starts). */
function addBends(tris: number[], uv: number[][], particleOf: (local: number) => number, out: BendSet, scale = 1, rest?: number[][]) {
  const opposite = new Map<string, { a: number; b: number; o: number[] }>();
  for (let t = 0; t < tris.length; t += 3) for (let e = 0; e < 3; e++) {
    const a = tris[t + e], b = tris[t + ((e + 1) % 3)], o = tris[t + ((e + 2) % 3)];
    const key = a < b ? `${a},${b}` : `${b},${a}`;
    const entry = opposite.get(key) ?? opposite.set(key, { a, b, o: [] }).get(key)!;
    entry.o.push(o);
  }
  for (const { a, b, o } of opposite.values()) {
    if (o.length !== 2) continue;
    const flat = (i: number) => (rest ? rest[i] : [uv[i][0], uv[i][1], 0]);
    addStencil([particleOf(a), particleOf(b), particleOf(o[0]), particleOf(o[1])], [flat(a), flat(b), flat(o[0]), flat(o[1])], out, scale);
  }
}

/**
 * One dihedral-angle bending stencil from `rest` (four points, 3D): shared edge
 * `(x0, x1)` and opposite vertices `x2` (tri 0,1,2) and `x3` (tri 0,3,1).
 * Stores the combined triangle area `A = A1 + A2`, rest edge length `L = |x1 - x0|`,
 * and signed rest dihedral angle `theta0 = atan2((n2_hat x n1_hat) . e_hat, n1_hat . n2_hat)`
 * in `(-pi, pi]` (exact `0` when flat).
 */
function addStencil(ids: number[], rest: number[][], out: BendSet, scale = 1) {
  const [x0, x1, x2, x3] = rest;
  const ex = x1[0] - x0[0], ey = x1[1] - x0[1], ez = x1[2] - x0[2];
  const l2 = ex * ex + ey * ey + ez * ez;
  if (l2 < 1e-16) return;
  const e1x = x2[0] - x0[0], e1y = x2[1] - x0[1], e1z = x2[2] - x0[2];
  const e2x = x3[0] - x0[0], e2y = x3[1] - x0[1], e2z = x3[2] - x0[2];
  const n1x = ey * e1z - ez * e1y, n1y = ez * e1x - ex * e1z, n1z = ex * e1y - ey * e1x;
  const n2x = e2y * ez - e2z * ey, n2y = e2z * ex - e2x * ez, n2z = e2x * ey - e2y * ex;
  const n1Len = Math.hypot(n1x, n1y, n1z), n2Len = Math.hypot(n2x, n2y, n2z);
  const area = (n1Len + n2Len) * 0.5;
  if (area < 1e-10 || n1Len < 1e-12 || n2Len < 1e-12) return;
  const l = Math.sqrt(l2);
  const invN1 = 1 / n1Len, invN2 = 1 / n2Len;
  const u1x = n1x * invN1, u1y = n1y * invN1, u1z = n1z * invN1;
  const u2x = n2x * invN2, u2y = n2y * invN2, u2z = n2z * invN2;
  const cosT = u1x * u2x + u1y * u2y + u1z * u2z;
  const cx = u2y * u1z - u2z * u1y, cy = u2z * u1x - u2x * u1z, cz = u2x * u1y - u2y * u1x;
  const sinT = (cx * ex + cy * ey + cz * ez) / l;
  const theta = Math.atan2(sinT, cosT);
  const restTheta = Math.abs(theta) < 1e-9 ? 0 : theta;
  out.quads.push(...ids);
  out.weights.push(0, 0, 0, 0);
  out.area.push(area);
  out.edgeLen.push(l);
  out.rest.push(restTheta);
  out.sign.push(restTheta === 0 ? 0 : restTheta > 0 ? 1 : -1);
  out.scale.push(scale);
}

/**
 * Stencils across the seams of a garment modelled in 3D: each edge two
 * pieces share, resting at the angle the pieces were modelled meeting at. A
 * seam is no hinge: without them a shoulder seam folded sharp.
 */
function addSeamBends(points: number[][], tris: number[], interiorBends: BendSet, out: BendSet, scale = 1) {
  const done = new Set<string>();
  for (let q = 0; q < interiorBends.quads.length; q += 4) {
    const a = interiorBends.quads[q], b = interiorBends.quads[q + 1];
    done.add(a < b ? `${a},${b}` : `${b},${a}`);
  }
  const opposite = new Map<string, { a: number; b: number; o: number[] }>();
  for (let t = 0; t < tris.length; t += 3) for (let e = 0; e < 3; e++) {
    const a = tris[t + e], b = tris[t + ((e + 1) % 3)], o = tris[t + ((e + 2) % 3)];
    const key = a < b ? `${a},${b}` : `${b},${a}`;
    if (done.has(key)) continue;
    const entry = opposite.get(key) ?? opposite.set(key, { a, b, o: [] }).get(key)!;
    entry.o.push(o);
  }
  for (const { a, b, o } of opposite.values()) {
    if (o.length !== 2) continue;
    addStencil([a, b, o[0], o[1]], [points[a], points[b], points[o[0]], points[o[1]]], out, scale);
  }
}

/**
 * An add-on cut in one with a panel (a lapel with its front): its points
 * added to the panel's group, its flat points already in the panel's frame,
 * and its own edges taking the place of the stretch of the panel's outline
 * between its first and last shared points. False if they are not on it.
 */
function joinGroup(group: ClothRenderGroup, piece: AddOnPiece, particleOf: (local: number) => number): boolean {
  const path = piece.joinPath ?? [], flat = group.flat;
  if (!flat || path.length < 2) return false;
  const localOf = new Map(group.particles.map((p, i) => [p, i]));
  const a = localOf.get(particleOf(path[0])), b = localOf.get(particleOf(path[path.length - 1]));
  if (a === undefined || b === undefined) return false;
  const ia = flat.outline.indexOf(a), ib = flat.outline.indexOf(b);
  if (ia < 0 || ib < 0) return false;
  const from = group.particles.length;
  const local = piece.uv.map((q, i) => {
    const have = localOf.get(particleOf(i));
    if (have !== undefined) return have;
    group.particles.push(particleOf(i));
    flat.uv.push([q[0], q[1]]);
    return group.particles.length - 1;
  });
  for (let t = 0; t < piece.tris.length; t += 3) group.tris.push(local[piece.tris[t]], local[piece.tris[t + 1]], local[piece.tris[t + 2]]);
  // Cut in one: the piece needs as much stretch to lie flat as the worse of the two did.
  flat.strain95 = Math.max(flat.strain95, piece.strain95 ?? 0);
  // The outline from a to b one way round or the other: the shared seam is the arc carrying `piece.shared` vertices,
  // AND any boundary vertices skipped over between shared points along the neckline/gorge (`neckPts` column thinning in
  // `collarPieces`) are bridged by `joinPath` rather than left as an unreferenced triangle outside `flat.outline`.
  const m = flat.outline.length, fwd = (ib - ia + m) % m;
  const inner = path.slice(1, -1).map((i) => local[i]);
  const rot = [...flat.outline.slice(ia), ...flat.outline.slice(0, ia)];
  const sharedLocal = new Set((piece.shared ?? []).map((sh) => localOf.get(particleOf(sh.local))).filter((v): v is number => v !== undefined));
  let fwdHits = 0, bwdHits = 0;
  for (let k = 1; k < fwd; k++) if (sharedLocal.has(rot[k])) fwdHits++;
  for (let k = fwd + 1; k < m; k++) if (sharedLocal.has(rot[k])) bwdHits++;
  // When both arcs have equal shared-vertex counts (e.g. a lapel whose roll line has 0 intermediate shared vertices
  // on `flat.outline`, or 1 hit on a corner), compare the spliced polygon area against the 2D triangle mesh area
  // so we never cut off the body of a cropped bolero!
  let replaceFwd: boolean;
  if (fwdHits !== bwdHits) {
    replaceFwd = fwdHits > bwdHits;
  } else {
    let triAbs = 0;
    for (let t = 0; t < group.tris.length; t += 3) {
      const p = flat.uv[group.tris[t]], q = flat.uv[group.tris[t + 1]], r = flat.uv[group.tris[t + 2]];
      triAbs += 0.5 * Math.abs((q[0] - p[0]) * (r[1] - p[1]) - (r[0] - p[0]) * (q[1] - p[1]));
    }
    const areaOf = (lp: number[]) => {
      let s = 0;
      for (let i = 0; i < lp.length; i++) {
        const p = flat.uv[lp[i]], q = flat.uv[lp[(i + 1) % lp.length]];
        s += p[0] * q[1] - q[0] * p[1];
      }
      return 0.5 * Math.abs(s);
    };
    const candFwd = [a, ...inner, ...rot.slice(fwd)];
    const candBwd = [a, ...rot.slice(1, fwd + 1), ...inner.slice().reverse()];
    replaceFwd = Math.abs(areaOf(candFwd) - triAbs) <= Math.abs(areaOf(candBwd) - triAbs);
  }
  let chosen = replaceFwd ? [a, ...inner, ...rot.slice(fwd)] : [a, ...rot.slice(1, fwd + 1), ...inner.slice().reverse()];
  // Keep CCW winding (positive signed area, matching flattenPanel).
  let s2 = 0;
  for (let i = 0; i < chosen.length; i++) {
    const p = flat.uv[chosen[i]], q = flat.uv[chosen[(i + 1) % chosen.length]];
    s2 += p[0] * q[1] - q[0] * p[1];
  }
  if (s2 < 0) chosen = [chosen[0], ...chosen.slice(1).reverse()];
  // Its edges' classes carried to the new outline: the panel's own edges keep
  // theirs, the add-on's (points of its own) have none.
  if (flat.edges) {
    const was = new Map<string, FlatEdge>(), om = flat.outline.length;
    flat.outline.forEach((p, k) => { const q = flat.outline[(k + 1) % om]; was.set(`${p},${q}`, flat.edges![k]); was.set(`${q},${p}`, flat.edges![k]); });
    flat.edges = chosen.map((p, k) => was.get(`${p},${chosen[(k + 1) % chosen.length]}`) ?? {});
  }
  if (flat.ids) while (flat.ids.length < flat.uv.length) flat.ids.push(-1);
  flat.outline = chosen;
  if (piece.source) (flat.parts ??= []).push({ name: piece.name, source: piece.source, points: local, outline: piece.outline.map((i) => local[i]), from });
  return true;
}

/**
 * What each edge of a piece sewn on is sewn to, for the pattern's labels and
 * notches: the panels under it (shared with it, tacked to, or stitched to),
 * or the other pieces sewn on that it is joined to; and on each panel, the
 * edges a piece is sewn along, marked sewn to it. `groups` from `panels` on
 * are the add-ons' own (`placed`, in order).
 */
/**
 * Pieces sewn on whose outlines are each other's mirror image (u to -u, in
 * any order round), in the same fabric: one pattern, cut as a pair (the two
 * sides of a hood, a pair of sleeves).
 */
function pairMirrored(groups: ClothRenderGroup[], list: GarmentAttachment[], body: string) {
  const short = (g: ClothRenderGroup) => g.name.slice(body.length + 2);
  const one = new Map<number, ClothRenderGroup>(), many = new Set<number>();
  for (const g of groups) {
    const m = g.flat?.source?.match(/^attached\.(\d+)$/);
    if (!m) continue;
    const k = Number(m[1]);
    if (one.has(k)) many.add(k); else one.set(k, g);
  }
  const key = (q: number[]) => `${q[0].toFixed(5)},${q[1].toFixed(5)}`;
  const entries = [...one].filter(([k]) => !many.has(k));
  for (let i = 0; i < entries.length; i++) for (let j = i + 1; j < entries.length; j++) {
    const [ka, ga] = entries[i], [kb, gb] = entries[j], A = list[ka], B = list[kb];
    if (!A || !B || ga.flat!.mirror || gb.flat!.mirror || A.outline.length !== B.outline.length || (A.material ?? '') !== (B.material ?? '')) continue;
    const mine = new Set(A.outline.map((q) => key([-q[0], q[1]])).map((s) => s.replace('-0.00000', '0.00000')));
    if (!B.outline.every((q) => mine.has(key(q).replace('-0.00000', '0.00000')))) continue;
    ga.flat!.mirror = short(gb);
    gb.flat!.mirror = short(ga);
  }
}

function sewnOnEdges(groups: ClothRenderGroup[], panels: number, placed: { piece: AddOnPiece; particleOf: (local: number) => number; group: number | null; onPiece: Map<number, string> }[], body: string) {
  const short = (g: ClothRenderGroup) => g.name.slice(body.length + 2);
  const owners = new Map<number, Set<string>>(), idOf = new Map<number, number>();
  groups.slice(0, panels).forEach((g) => g.particles.forEach((p, l) => {
    (owners.get(p) ?? owners.set(p, new Set()).get(p)!).add(short(g));
    const id = g.flat?.ids?.[l];
    if (id !== undefined && id >= 0) idOf.set(p, id);
  }));
  const addOnOf = new Map<number, string>();
  for (const r of placed) r.piece.uv.forEach((_, l) => { const p = r.particleOf(l); if (!owners.has(p) && !addOnOf.has(p)) addOnOf.set(p, r.piece.name); });
  const meet = (sets: (Set<string> | undefined)[]) => {
    if (sets.some((x) => !x)) return new Set<string>();
    const [a, ...rest] = sets as Set<string>[];
    return new Set([...a].filter((v) => rest.every((b) => b.has(v))));
  };
  const joinedBy = new Map<string, Map<number, Set<string>>>();
  const join = (piece: string, local: number, other: string) => {
    const m = joinedBy.get(piece) ?? joinedBy.set(piece, new Map()).get(piece)!;
    (m.get(local) ?? m.set(local, new Set()).get(local)!).add(other);
  };
  for (const r of placed) {
    for (const j of r.piece.joinTo ?? []) { join(r.piece.name, j.local, j.piece); join(j.piece, j.at, r.piece.name); }
    for (const [a, b] of r.piece.selfStitches ?? []) { join(r.piece.name, a, r.piece.name); join(r.piece.name, b, r.piece.name); }
    for (const [l, on] of r.onPiece) join(r.piece.name, l, on);
    for (const sh of r.piece.shared ?? []) if (sh.piece) { join(r.piece.name, sh.local, sh.piece); if (sh.at !== undefined) join(sh.piece, sh.at, r.piece.name); }
  }
  for (const r of placed) {
    const { piece, particleOf } = r;
    // The panels each of its points is sewn to, and the garment's points it is sewn at.
    const sewn = new Map<number, Set<string>>(), at = new Set<number>();
    const mark = (l: number, set: Set<string>) => { if (!set.size) return; const s0 = sewn.get(l) ?? sewn.set(l, new Set()).get(l)!; set.forEach((v) => s0.add(v)); };
    for (const sh of piece.shared ?? []) { const p = particleOf(sh.local); if (owners.has(p)) { mark(sh.local, owners.get(p)!); at.add(p); } }
    for (const tk of piece.tacks) { if (tk.lift || r.onPiece.has(tk.local)) continue; const set = meet(tk.tri.map((p) => owners.get(p))); mark(tk.local, set); if (set.size) tk.tri.forEach((p) => at.add(p)); }
    for (const st of piece.stitches ?? []) if (owners.has(st.particle)) { mark(st.local, owners.get(st.particle)!); at.add(st.particle); }
    // The panels' edges it is sewn along: marked sewn to it, and their line what its own edge is named.
    const lines = new Map<string, number>();
    for (let k = 0; k < panels; k++) {
      const g = groups[k], f = g.flat;
      if (!f?.edges) continue;
      const m = f.outline.length;
      for (let e = 0; e < m; e++) {
        if (!at.has(g.particles[f.outline[e]]) || !at.has(g.particles[f.outline[(e + 1) % m]])) continue;
        const was = f.edges[e] ?? {};
        f.edges[e] = { ...was, line: was.line ?? piece.sewnLine ?? piece.name, sewn: true, to: [...new Set([...(was.to ?? []), piece.name])] };
        const ln = f.edges[e].line!;
        lines.set(ln, (lines.get(ln) ?? 0) + 1);
      }
    }
    if (r.group === null) continue;
    const g = groups[r.group], f = g.flat;
    if (!f) continue;
    const line = piece.sewnLine ?? [...lines].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'sewn on';
    const joined = joinedBy.get(piece.name) ?? new Map<number, Set<string>>();
    const m = f.outline.length;
    f.edges = f.outline.map((a, k) => {
      const b = f.outline[(k + 1) % m];
      const to = meet([sewn.get(a), sewn.get(b)]);
      if (to.size) return { line, sewn: true, to: [...to].sort() };
      const with_ = meet([joined.get(a), joined.get(b)]);
      if (with_.size) { const other = [...with_].sort()[0]; return { line: [piece.name, other].sort().join('/'), sewn: true, to: [other] }; }
      return {};
    });
    const stitchId = new Map<number, number>();
    for (const st of piece.stitches ?? []) if (idOf.has(st.particle) && !stitchId.has(st.local)) stitchId.set(st.local, idOf.get(st.particle)!);
    f.ids = piece.uv.map((_, l) => idOf.get(particleOf(l)) ?? stitchId.get(l) ?? -1);
  }
}

/** A draft without what only paints it (colours, prints, grain), at any depth: what its shell does not depend on. */
const paintless = (v: unknown): unknown => (Array.isArray(v) ? v.map(paintless)
  : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([k]) => k !== 'rgba' && k !== 'pattern' && k !== 'pieceGrains').map(([k, x]) => [k, paintless(x)]))
  : v);
const shellCache = new Map<string, GarmentShell>();
/**
 * garmentShell, kept by everything it depends on (most of a garment's
 * modelling): a garment recoloured, or a trim, pocket, collar or piece of
 * it, is modelled again from the same shell (urban_collection's recolour
 * was 2 s of clothModel). Copied out, so nothing done to one changes another.
 */
function paintlessShell(draft: GarmentDraft, form: BodyFormMeasurements, layer: number, fabric: Pick<ClothMaterial, 'give' | 'easeIn'>, sceneFabrics: readonly string[]): GarmentShell {
  const key = JSON.stringify([paintless(draft), form, layer, fabric.give, fabric.easeIn]);
  const hit = shellCache.get(key);
  if (hit) { shellCache.delete(key); shellCache.set(key, hit); return structuredClone(hit); }
  const shell = garmentShell(draft, form, layer, fabric, sceneFabrics);
  shellCache.set(key, structuredClone(shell));
  while (shellCache.size > 16) shellCache.delete(shellCache.keys().next().value!);
  return shell;
}

/**
 * A cloth's model: everything the solver needs of it, from its node, where it
 * stands, and the scene it is in (its form, the scene's fabrics). Pure: kept
 * by the memo when one is set (clothMemo), checked first either way.
 */
export function clothModel(node: SceneNode, world: THREE.Matrix4, scene: SceneNode[]): ClothModel {
  assertClothSpec(node.cloth!, node.name || node.id);
  return clothMemoised('clothModel', [node, Array.from(world.elements), scene], () => modelCloth(node, world, scene));
}

/**
 * Extracts independent (non-mirrored) panel flattening tasks for a garment node so
 * `clothModelWorker` can fan their ARAP flattens out across idle worker slots.
 * Returns null when the node is not a garment or has fewer than 2 independent panels.
 */
export function prepareGarmentFlattenTasks(node: SceneNode, scene: SceneNode[]): { panelIndices: number[]; tasks: FlattenTask[]; shell: GarmentShell } | null {
  const spec = node.cloth;
  if (!spec?.garment) return null;
  const name = node.name || node.id;
  const form = garmentForm(spec.garment, scene);
  if (!form) return null;
  const material = specFabric(spec), materialName: FabricName = garmentFabricName(spec);
  const fabrics = spec.sceneFabrics;
  const asPieces = spec.layout === 'pieces';
  const quilting = quiltingSettings(spec.garment);
  const hasQuiltPuff = !asPieces && !!quilting && quilting.puff > 0;
  const standLayer = (spec.layer ?? 0) + (hasQuiltPuff ? liningRoom(material.thickness) / LAYER_GAP : 0);
  const shell = paintlessShell({ ...spec.garment, material: materialName }, form, standLayer, material, Object.keys(fabrics ?? {}));
  const settings = garmentSettings(spec.garment);
  const seamPaths = shell.seams.map((sm) => sm.path);
  const sides = fullSides(shell, settings.fullness, material);
  const mates = mirrorPanels(shell);
  const eases = shell.panels.map((_, k) => panelEdgeEase(shell, sides, k));
  const easedAlike = (k: number, j: number) => {
    const ek = eases[k], ej = eases[j], m = shell.mirror!;
    if (!ek && !ej) return true;
    return shell.panels[j].tris.every((t) => [0, 1, 2].every((e) => {
      const a = shell.tris[3 * t + e], b = shell.tris[3 * t + ((e + 1) % 3)];
      return (ej?.(a, b) ?? 0) === (ek?.(m[a], m[b]) ?? 0);
    }));
  };
  const shellPoints = shell.cut ?? shell.points;
  const panelIndices: number[] = [];
  const tasks: FlattenTask[] = [];
  shell.panels.forEach((panel, k) => {
    const j = mates?.[k];
    if (j !== undefined && j < k && easedAlike(k, j)) return;
    const mine = sides.filter((s) => s.panel === k && s.kind === 'ease');
    const easeEntries: FlattenEaseEntry[] | undefined = mine.length
      ? mine.map((s) => ({ edges: [...s.edges], ratio: s.ratio }))
      : undefined;
    panelIndices.push(k);
    tasks.push({
      name: panel.name,
      shellPoints,
      shellTris: shell.tris,
      panelTris: panel.tris,
      seamPaths,
      arapIters: 15,
      upAxis: panel.upAxis ?? [0, 0, 1],
      ...(easeEntries ? { easeEntries } : {}),
      ...(shell.lengthen ? { lengthen: shell.lengthen } : {}),
    });
  });
  if (tasks.length < 2) return null;
  if (!name) return null;
  return { panelIndices, tasks, shell };
}

/**
 * Async variant of `clothModel`: when `flattenBatch` is provided (e.g. by
 * `clothModelWorker` fanning out across idle `clothModelClient` workers),
 * flattens independent garment panels in parallel before assembling the model.
 */
export async function clothModelAsync(
  node: SceneNode,
  world: THREE.Matrix4,
  scene: SceneNode[],
  flattenBatch?: (tasks: FlattenTask[]) => Promise<FlatPiece[] | null>,
): Promise<ClothModel> {
  assertClothSpec(node.cloth!, node.name || node.id);
  if (flattenBatch && node.cloth?.garment) {
    const prep = prepareGarmentFlattenTasks(node, scene);
    if (prep && prep.tasks.length >= 2) {
      const results = await flattenBatch(prep.tasks);
      if (results && results.length === prep.tasks.length) {
        const preFlattened = new Map<number, FlatPiece>();
        for (let i = 0; i < prep.panelIndices.length; i++) preFlattened.set(prep.panelIndices[i], results[i]);
        return clothMemoised('clothModel', [node, Array.from(world.elements), scene], () => modelCloth(node, world, scene, preFlattened, prep.shell));
      }
    }
  }
  return clothModel(node, world, scene);
}

function modelCloth(node: SceneNode, world: THREE.Matrix4, scene: SceneNode[], preFlattened?: Map<number, FlatPiece>, preShell?: GarmentShell): ClothModel {
  const spec = node.cloth!;
  // A kind or fabric that is not one stops here in words: read off undefined, it hung the worker.
  assertClothSpec(spec, node.name || node.id);
  // A garment's fabric is its draft's (garmentFabricName), the scene's own fabrics among them (sceneFabrics).
  const material = specFabric(spec), materialName: FabricName = spec.garment ? garmentFabricName(spec) : spec.material ?? 'jersey';
  const fabrics = spec.sceneFabrics;
  const sewTime = spec.sewTime ?? DEFAULT_SEW_TIME;
  const name = node.name || node.id;
  const v = new THREE.Vector3();
  const toWorld = (p: number[]) => { v.set(p[0], p[1], p[2]).applyMatrix4(world); return [v.x, v.y, v.z]; };
  const edges = new EdgeSet(), bends = new BendSet(), limits = new EdgeSet();
  const elastics: number[] = [], elasticRest: number[] = [], elasticFlat: number[] = [], elasticAlpha: number[] = [];
  const tacks: ClothTack[] = [];
  const boards: Board[] = [];
  const drop: number[] = [];
  const rods: RodConstraints = { links: [], linkRest: [], bends: [], bendRest: [], bendAlpha: [] };
  const groups: ClothRenderGroup[] = [];
  const tris: number[] = [];
  let x0: number[][] = [];
  let mass: number[] = [];
  const dampByParticle = new Map<number, number>();
  let wornPosByLineParticle: Map<number, [number, number, number]> | null = null;
  const stitches: number[] = [], stitchSew: number[] = [];
  const zips: ClothZip[] = [];
  const addStitch = (a: number, b: number, sew = sewTime) => {
    if (a === b) return;
    stitches.push(a, b);
    stitchSew.push(sew);
  };
  const ties: ClothTieSpec[] = [];
  const addMass = (a: number, b: number, c: number, area: number, density = material.arealDensity) => {
    const m = (density * area) / 3;
    mass[a] += m; mass[b] += m; mass[c] += m;
  };
  const flatArea = (p: number[], q: number[], r: number[]) => Math.abs((q[0] - p[0]) * (r[1] - p[1]) - (r[0] - p[0]) * (q[1] - p[1])) / 2;
  const dist3 = (a: number[], b: number[]) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

  /** Embeds an elastic band along a run of particles (closed loop or open chain). */
  const addElasticRun = (run: number[], closed: boolean, cfg: { ratio?: number; length?: number; stiffness?: number }) => {
    if (run.length < 2) return;
    const pts = closed ? [...run, run[0]] : run;
    const segLen: number[] = [];
    let totalFlat = 0;
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1], b = pts[i];
      const d = edges.getLen(a, b) ?? dist3(x0[a], x0[b]);
      segLen.push(d);
      totalFlat += d;
    }
    if (totalFlat < 1e-6) return;
    const ratio = Math.max(0.25, Math.min(1, cfg.length !== undefined ? cfg.length / totalFlat : (cfg.ratio ?? ELASTIC_RATIO)));
    const stiffness = Math.max(0.1, cfg.stiffness ?? ELASTIC_STIFFNESS);
    const onRun = new Set<number>(run);
    for (let i = 1; i < pts.length; i++) edges.setMinRatio(pts[i - 1], pts[i], ratio);
    // Also let triangles sharing an edge with the elastic run ease slightly so the first row of triangles never locks into a sawtooth.
    for (let t = 0; t < tris.length; t += 3) {
      const a = tris[t], b = tris[t + 1], c = tris[t + 2];
      if (!onRun.has(a) && !onRun.has(b) && !onRun.has(c)) continue;
      const adjRatio = 0.5 * (1 + ratio);
      edges.setMinRatio(a, b, adjRatio);
      edges.setMinRatio(b, c, adjRatio);
      edges.setMinRatio(c, a, adjRatio);
    }
    const nSeg = segLen.length;
    const hops: [number, number][] = [[1, 0.5], [2, 0.3], [4, 0.2]];
    for (const [hop, wHop] of hops) {
      if (hop >= run.length) continue;
      const limit = closed ? run.length : run.length - hop;
      for (let i = 0; i < limit; i++) {
        const a = run[i], b = run[(i + hop) % run.length];
        if (a === b) continue;
        let dFlat = 0;
        for (let s = 0; s < hop; s++) dFlat += segLen[(i + s) % nSeg];
        const rest = ratio * dFlat;
        const alpha = rest / (stiffness * wHop);
        elastics.push(a, b);
        elasticRest.push(rest);
        elasticFlat.push(dFlat);
        elasticAlpha.push(alpha);
      }
    }
  };

  /** Where the triangles of what is sewn onto a garment begin (an outer layer is kept off them as off the garment). */
  let overlayTrisStart: number | undefined;
  let fitTo: string | undefined;
  let loose = false;
  /** Laid out as cut pieces (ClothModel.laidOut). */
  let laidOut = false;
  let garmentParts: string[] | undefined;
  let draftedAtElbow = false;

  const warnings: string[] = [];
  // A garment's named lines as worn (segments of shell points, the first particles): what a piece can be sewn along.
  let garmentLines: { name: string; path: number[] }[] | undefined;
  if (spec.garment) {
    const form = { bodyForm: garmentForm(spec.garment, scene) };
    if (!form.bodyForm) throw new Error(`the garment '${name}' is fitted to '${spec.garment.fitTo}', which is not a body form here`);
    fitTo = spec.garment.fitTo;
    loose = !spec.garment.fitTo;
    // Quilted puff chambers keep a physical inner lining mesh and stand off the body by the lining's room.
    // Unquilted lined garments use a composite two-sided shell (no duplicate colliding lining mesh, no standLayer inflation).
    const asPieces = spec.layout === 'pieces';
    const quilting = quiltingSettings(spec.garment);
    const hasQuiltPuff = !asPieces && !!quilting && quilting.puff > 0;
    const standLayer = (spec.layer ?? 0) + (hasQuiltPuff ? liningRoom(material.thickness) / LAYER_GAP : 0);
    const shell = preShell ?? paintlessShell({ ...spec.garment, material: materialName }, form.bodyForm, standLayer, material, Object.keys(fabrics ?? {}));
    if (shell.warnings?.length) warnings.push(...shell.warnings);
    if (shell.part?.length) garmentParts = [...new Set(shell.part)];
    if (shell.draftedAtElbow) draftedAtElbow = true;
    x0 = shell.points.map(toWorld);
    mass = new Array(x0.length).fill(0);
    const settings = garmentSettings(spec.garment);
    // What it fuses to interfacing, by piece (a jacket's fronts and collar, if a woven): firmer, heavier, giving no more.
    const interfacing = garmentInterfacing(spec.garment, material);
    /** What pieceFabrics says of a piece, its entries merged in order. */
    const fabricOf = (piece: string): GarmentPieceFabric => Object.assign({}, ...(settings.pieceFabrics ?? []).filter((f) => pieceNamePicks(piece, f.piece)));
    /** Grain angle (degrees from +v) for a piece: exact match wins, else last matching pieceNamePicks entry, else 0. */
    const grainOf = (piece: string): number => {
      const map = settings.pieceGrains;
      if (!map) return 0;
      if (Object.hasOwn(map, piece)) return map[piece];
      let deg = 0;
      for (const [k, v] of Object.entries(map)) if (pieceNamePicks(piece, k)) deg = v;
      return deg;
    };
    const L = bodyLandmarks(form.bodyForm);
    const colour = settings.rgba;
    const lining = liningSettings(spec.garment) ?? (quilting ? {
      ...LINING_DEFAULTS,
      facing: 0,
      turnUp: 0,
      jump: 0,
      rgba: [colour[0] * LINING_SHADE, colour[1] * LINING_SHADE, colour[2] * LINING_SHADE, colour[3] ?? 1],
    } : null);
    const compositeLining = !!lining && !hasQuiltPuff;
    const liningMat = lining ? resolveClothMaterial(fabricMaterial(lining.material, fabrics)) : null;
    const liningMatFor = (pieceName: string): ClothMaterial | null => {
      if (!compositeLining || !lining) return null;
      const lfab = fabricOf(`lining_${pieceName}`);
      const lMatName: FabricName = lfab.material ?? lining.material;
      return lfab.material || lfab.materialOverrides
        ? resolveClothMaterial(fabricMaterial(lMatName, fabrics), lfab.materialOverrides)
        : liningMat!;
    };
    const seamPaths = shell.seams.map((sm) => sm.path);
    // Fullness sewn into its seams: ease flattened into a piece, gathers and pleats spread into it.
    const sides = fullSides(shell, settings.fullness, material);
    const panelOf: number[] = [];
    // As pieces: each panel its own particles, laid flat a little off its
    // place on the form, in the plane it faces; a shell point two panels
    // share becomes a stitch between their copies, closed when the scene plays.
    laidOut = asPieces;
    if (asPieces) { x0 = []; mass = []; }
    const copies = new Map<number, number[]>(), copyWedge = new Map<number, number[]>();
    // Points on an open seam (a jacket's front) belong to the cloth on each
    // side of the cut separately: round each, its panels fall into wedges
    // parted by the open edges there (openWedges), and each wedge past the
    // first gets its own, unsewn copy. Panels on one side, a yoke and the
    // front below it, share theirs and stay sewn.
    const openPoints = new Set<number>();
    for (const sm of shell.seams) if (sm.open) for (const i of sm.path) openPoints.add(i);
    const wedges = openWedges(shell);
    /** Each open point's particle per wedge (the first wedge to reach it keeps the point), and the first panel in each wedge. */
    const wedgeParticle = new Map<number, Map<number, number>>(), wedgePanel = new Map<number, Map<number, number>>();
    const trimList = trimPoints(shell.points, [...shell.edges, ...shell.seams, ...(shell.marks ?? [])], settings.trims ?? [], shell.tris, form.bodyForm);
    const sliderDrawn = new Set<TrimPlace>();
    const pointDrawn = new Set<TrimPlace>();
    // Negative ease: the pattern cut narrower than the form, by the ease
    // over the girth under each point (a band's own ease at its top edge,
    // easing to the garment's over 8 cm), as far as the fabric gives.
    const ease = Math.min(0, settings.ease), bandEase = settings.top !== 'neck' && !settings.over ? Math.min(0, settings.waistEase ?? settings.ease) : ease;
    const minScale = 1 / (1 + Math.max(0.02, material.give * 0.9));
    const cutPts = shell.cut ?? shell.points;
    const zTop = cutPts.reduce((m, p) => Math.max(m, p[2]), -Infinity);
    const uScale = (i: number, girth = shell.girth?.[i] ?? 0) => {
      const t = Math.min(1, Math.max(0, (zTop - cutPts[i][2]) / 0.08));
      const e = bandEase + (ease - bandEase) * t;
      return e < 0 && girth > 0 ? Math.max(minScale, 1 + e / girth) : 1;
    };
    // Measured round the part a panel covers, all of it: a body panel's
    // points by an armhole nearer the arm than the body, a sleeve's nearer
    // the body, took that part's girth, three times the ease's share, and the
    // panel scaled across from its middle jumped there (a stretch top's
    // underarm cut 8x longer than it was built: set in, the sleeve went
    // through the back). Each such point takes the girth of the nearest
    // point of the panel's own part.
    const panelGirths = (pts: number[]) => {
      const part = shell.part, girth = shell.girth;
      if (!part || !girth) return pts.map((g) => girth?.[g] ?? 0);
      const votes = new Map<string, number>();
      for (const g of pts) votes.set(part[g], (votes.get(part[g]) ?? 0) + 1);
      const own = [...votes].sort((a, b) => b[1] - a[1])[0]?.[0];
      const mine = pts.filter((g) => part[g] === own);
      return pts.map((g) => {
        if (part[g] === own || !mine.length) return girth[g];
        let best = mine[0], bd = Infinity;
        for (const q of mine) { const d = (cutPts[q][0] - cutPts[g][0]) ** 2 + (cutPts[q][1] - cutPts[g][1]) ** 2 + (cutPts[q][2] - cutPts[g][2]) ** 2; if (d < bd) { bd = d; best = q; } }
        return girth[best];
      });
    };

    const panelSide: ('left' | 'right')[] = [];
    // The limb a panel is worn over, by what most of its points are nearest; null for the body
    // or legs whose trouser panels extend onto the hip/pelvis where curling round legL/legR would
    // overlap across the crotch/hips.
    const limbs = asPieces ? formLimbs(form.bodyForm) : null;
    const limbUnder = (points: number[]) => {
      if (!limbs) return null;
      const votes = new Map<string, number>();
      for (const g of points) if (g >= 0 && shell.part?.[g]) votes.set(shell.part[g], (votes.get(shell.part[g]) ?? 0) + 1);
      const top = [...votes].sort((a, b) => b[1] - a[1])[0];
      return top && 2 * top[1] > points.length && (top[0] === 'armL' || top[0] === 'armR') ? (limbs[top[0] as LimbName].straight ?? limbs[top[0] as LimbName].path) : null;
    };
    const puffByParticle = new Map<number, number>();
    const standWidth = (trim: GarmentTrim) => trim.stand ?? 2.2 * (trim.size ?? TRIM_DEFAULTS.button.size);
    const shellNormals = vertexNormals(shell.points, shell.tris, world);
    const hostPanels: HostPanel[] = [], wornPanels: HostPanel[] = [];
    const curledPanels = new Set<number>();
    // Laid out as pieces, a spread piece's seam points sewn to the seam's nearest shell point, closing as the rest do.
    const spreadStitches: [number, number][] = [];
    const seamTackAt: { particle: number; group: number; a: number; b: number; t: number; offset: number; across: number }[] = [];
    const pressTackAt: { particle: number; tri: [number, number, number]; bary: [number, number, number]; offset: number }[] = [];
    const spreadRows = new Map<number, { ratio: number; row: [number, number][] }>();
    // Each panel's piece as cut: its group, its points' shell points, its outline; classified once all are cut.
    const cutPieces: { group: number; name: string; ids: number[]; outline: number[]; near?: number[] }[] = [];
    // A panel the mirror image of one before it (shellMirror), eased alike, is
    // that one's piece mirrored: left and right cut the same, exactly.
    const mates = mirrorPanels(shell);
    const eases = shell.panels.map((_, k) => panelEdgeEase(shell, sides, k));
    const easedAlike = (k: number, j: number) => {
      const ek = eases[k], ej = eases[j], m = shell.mirror!;
      if (!ek && !ej) return true;
      return shell.panels[j].tris.every((t) => [0, 1, 2].every((e) => {
        const a = shell.tris[3 * t + e], b = shell.tris[3 * t + ((e + 1) % 3)];
        return (ej?.(a, b) ?? 0) === (ek?.(m[a], m[b]) ?? 0);
      }));
    };
    const flats: FlatPiece[] = [];
    /** Each panel cut as another's piece mirrored, and that other. */
    const mirroredOf = new Map<number, number>();
    shell.panels.forEach((panel, k) => {
      const j = mates?.[k];
      if (j !== undefined && j < k && easedAlike(k, j)) { flats.push(mirrorFlat(flats[j], shell.mirror!, panel.name)); mirroredOf.set(k, j).set(j, k); return; }
      const flat = preFlattened?.get(k) ?? flattenPanel(panel.name, shell.cut ?? shell.points, shell.tris, panel.tris, seamPaths, 15, panel.upAxis, eases[k], shell.lengthen);
      if (ease < 0 || bandEase < 0) {
        const girths = panelGirths(flat.points);
        for (let i = 0; i < flat.uv.length; i++) flat.uv[i] = [flat.uv[i][0] * uScale(flat.points[i], girths[i]), flat.uv[i][1]];
      }
      // Its own mirror image, eased the same either side: exactly so flat.
      flats.push(j === k && easedAlike(k, k) ? symmetricFlat(flat, panel.tris, shell.tris, shell.mirror!) : flat);
    });
    // Its pattern piece redrawn (outlines): the garment rests at, is cut to and
    // is lined as the piece so drawn; gathered or pleated, it is spread from it.
    /** Panels redrawn on one side only: no longer their mate's mirror image. */
    const unmirrored = new Set<number>();
    /** Each shell edge's cut length over its length as modelled, where a redrawn piece changed it. */
    const redrawnStretch = new Map<string, number>();
    shell.panels.forEach((panel, k) => {
      const was = flats[k];
      const mate = mates?.[k] !== undefined && mates[k] !== k ? shell.panels[mates[k]!].name : undefined;
      const redrawn = outlineEditsFor(settings.outlines, panel.name, mate);
      if (redrawn.length) {
        flats[k] = { ...was, uv: warpPiece(was.uv, was.outline, redrawn) };
        const now = flats[k];
        for (let t = 0; t < now.tris.length; t += 3) for (let e = 0; e < 3; e++) {
          const i = now.tris[t + e], j = now.tris[t + ((e + 1) % 3)], a = now.points[i], b = now.points[j];
          const l0 = Math.hypot(was.uv[i][0] - was.uv[j][0], was.uv[i][1] - was.uv[j][1]);
          if (a < 0 || b < 0 || l0 < 1e-9) continue;
          redrawnStretch.set(a < b ? `${a},${b}` : `${b},${a}`, Math.hypot(now.uv[i][0] - now.uv[j][0], now.uv[i][1] - now.uv[j][1]) / l0);
        }
      }
      if (settings.outlines?.some((o) => (o.piece === panel.name || o.piece === mate) && o.mirror === false)) unmirrored.add(k);
    });
    // Gathered or pleated: spread along its seam and meshed afresh (garmentSpread), its new points new particles.
    // Where both sides of a seam are spread, the side laid over the other
    // (spreadOver) after it, clear of its layers along the seam (a gathered
    // skirt over the release tucks of its bodice).
    const spreads: (ReturnType<typeof spreadPanel>)[] = new Array(shell.panels.length).fill(null);
    const overs = shell.panels.map((_, k) => spreadOver(sides, k));
    shell.panels.forEach((_, k) => { if (!overs[k]) spreads[k] = spreadPanel(shell, k, flats[k], sides, clothLayerGap(material.thickness)); });
    shell.panels.forEach((_, k) => {
      if (!overs[k]) return;
      const across = new Set(sides.find((sd) => sd.panel === k && sd.kind !== 'ease')!.across.values());
      const layers = [...across].flatMap((p) => spreads[p]?.seamLayers ?? []);
      // The panel across's layers within a couple of mesh steps along the seam: its folds' top layers and their turns.
      const reach = 2 * meshSpacing(flats[k]);
      const under = (q: number[]) => {
        let y = 0;
        for (const l of layers) if (l.y > y && Math.hypot(l.at[0] - q[0], l.at[1] - q[1], l.at[2] - q[2]) < reach) y = l.y;
        return y;
      };
      spreads[k] = spreadPanel(shell, k, flats[k], sides, clothLayerGap(material.thickness), under);
    });
    // Fine isotropic 2D-pattern sleeve remeshing (~11 mm) on non-spread sleeve panels.
    // Canonical side is remeshed and mirrored bit-for-bit to its mate so L/R symmetry & `flat.mirror` hold.
    const remeshed: (RemeshedPanel | null)[] = new Array(shell.panels.length).fill(null);
    shell.panels.forEach((panel, k) => {
      if (spreads[k] || !panel.name.startsWith('sleeve')) return;
      const mate = mirroredOf.get(k);
      if (mate !== undefined && mate < k && !unmirrored.has(k) && !unmirrored.has(mate) && remeshed[mate]) {
        remeshed[k] = mirrorRemeshedPanel(remeshed[mate]!, panel.name, shell.mirror!, shell.points);
        return;
      }
      remeshed[k] = remeshFlatPanel(flats[k], shell.points);
    });
    /** Flat placement frame of panel `k` in `pieces` layout. */
    const flatPanelFrame = (k: number, extraStandOff = 0) => {
      const panel = shell.panels[k], centre = [0, 0, 0];
      for (const t of panel.tris) for (let q = 0; q < 3; q++) { const a = shell.points[shell.tris[3 * t + q]]; for (let c = 0; c < 3; c++) centre[c] += a[c] / (3 * panel.tris.length); }
      if (Math.abs(centre[0]) < 1e-6) centre[0] = 0;
      const nl = Math.hypot(centre[0], centre[1]);
      let n = nl > 0.02 ? [centre[0] / nl, centre[1] / nl, 0] : [0, -1, 0];
      // Keep split front/back panels (jacket fronts, trouser legs) facing mostly
      // forward/back instead of swinging 45–65° outward into the bent forearm or
      // crowding both front and back trouser panels onto the outside of the leg.
      const keepForward = !curledPanels.has(k) && Math.abs(centre[1]) > 0.02 && Math.abs(centre[0]) > 0.02;
      if (keepForward) {
        const sx = Math.sign(centre[0]) * 0.25, sy = Math.sign(centre[1]);
        const l = Math.hypot(sx, sy);
        n = [sx / l, sy / l, 0];
      }
      const right = [-n[1], n[0], 0];
      const stand = PIECE_STAND_OFF + extraStandOff;
      const along = centre[0] * n[0] + centre[1] * n[1] + stand;
      let ox = keepForward ? centre[0] + n[0] * stand : n[0] * along;
      const oy = keepForward ? centre[1] + n[1] * stand : n[1] * along;
      const uv = (spreads[k] ?? remeshed[k]?.flat ?? flats[k]).uv;
      if (keepForward && (shell.inserts?.length ?? 0) > 0) {
        // Keep split left/right panels clear of the x = 0 midline when inserts
        // (e.g. a trouser crotch gusset) sit between mirrored L/R panels.
        const sx = Math.sign(centre[0]);
        let minSide = Infinity;
        for (const [u] of uv) minSide = Math.min(minSide, sx * (ox + right[0] * u));
        if (minSide < 0.002) ox += sx * (0.002 - minSide);
      }
      const zMean = uv.reduce((acc, q) => acc + q[1], 0) / uv.length;
      return { n, right, ox, oy, zc: centre[2], zMean };
    };
    const asPiecesLocal: (number[][] | null)[] = new Array(shell.panels.length).fill(null);
    const asPiecesOut: (number[][] | null)[] = new Array(shell.panels.length).fill(null);
    shell.panels.forEach((panel, k) => {
      const flat = flats[k], spread = spreads[k], remesh = remeshed[k];
      let piece: FlatPiece = flat;
      if (spread) {
        const turn = new THREE.Vector3();
        const ids = spread.points.map((g, l) => {
          if (asPieces) return g;
          if (g >= 0) { if (spread.own[l]) x0[g] = toWorld(spread.start[l]); return g; }
          x0.push(toWorld(spread.start[l])); mass.push(0);
          shellNormals.push(turn.set(spread.normal[l][0], spread.normal[l][1], spread.normal[l][2]).transformDirection(world).toArray());
          return x0.length - 1;
        });
        // Its ease and darts as carried onto its own mesh: the flat piece's are by the flat piece's corners and points.
        piece = { ...flat, points: ids, uv: spread.uv, tris: spread.tris, outline: spread.outline, edgeEase: spread.edgeEase, darts: spread.darts };
      } else if (remesh) {
        const rNorms = asPieces ? null : vertexNormals(remesh.points3d, remesh.flat.tris, world);
        const ids = remesh.flat.points.map((g, l) => {
          if (asPieces) return g;
          if (g >= 0) return g;
          x0.push(toWorld(remesh.points3d[l])); mass.push(0);
          shellNormals.push(rNorms![l]);
          return x0.length - 1;
        });
        piece = { ...remesh.flat, points: ids };
      }
      let particleOf = (local: number) => piece.points[local];
      let facing = [0, -1, 0];
      /** Laid out curled round a limb: each point's outward direction. */
      let outOf: number[][] | null = null;
      if (!asPieces && openPoints.size) {
        const own = new Map<number, number>();
        const localWedge = pieceWedges(wedges, shell.tris, piece, k);
        piece.points.forEach((g, local) => {
          if (!openPoints.has(g)) return;
          const w = localWedge[local];
          const at = wedgeParticle.get(g) ?? wedgeParticle.set(g, new Map()).get(g)!;
          const by = wedgePanel.get(g) ?? wedgePanel.set(g, new Map()).get(g)!;
          if (!at.has(w)) {
            if (!at.size) at.set(w, g);
            else { at.set(w, x0.length); x0.push(x0[g].slice()); mass.push(0); }
            by.set(w, k);
          }
          if (at.get(w) !== g) own.set(local, at.get(w)!);
        });
        if (own.size) particleOf = (local: number) => own.get(local) ?? piece.points[local];
      }
      if (asPieces) {
        const base = x0.length;
        const mate = mirroredOf.get(k);
        const matePts = mate !== undefined && mate < k && !unmirrored.has(k) && !unmirrored.has(mate) ? asPiecesLocal[mate] : null;
        if (matePts && matePts.length === piece.uv.length) {
          const pts = matePts.map((p) => [-p[0], p[1], p[2]]);
          asPiecesLocal[k] = pts;
          for (const p of pts) x0.push(toWorld(p));
          if (curledPanels.has(mate!)) {
            curledPanels.add(k);
            const mateOut = asPiecesOut[mate!];
            if (mateOut) {
              const mirroredOut = mateOut.map((o) => [-o[0], o[1], o[2]]);
              asPiecesOut[k] = mirroredOut;
              const d = new THREE.Vector3();
              outOf = mirroredOut.map((o) => d.set(o[0], o[1], o[2]).transformDirection(world).toArray());
            }
          }
          const f = curledPanels.has(k) ? null : flatPanelFrame(k);
          const n = f ? f.n : [0, -1, 0];
          facing = new THREE.Vector3(n[0], n[1], n[2]).transformDirection(world).toArray();
        } else {
          // Worn over an arm (most of its points nearest one), curled round it instead (pieceCurl).
          const limb = limbUnder(remesh ? flat.points : piece.points);
          const curled = limb ? curlRound(piece.uv, piece.tris, remesh ? remesh.points3d : piece.points.map((g) => (g >= 0 ? shell.points[g] : null)), limb) : null;
          if (curled) {
            curledPanels.add(k);
            asPiecesLocal[k] = curled.at;
            asPiecesOut[k] = curled.out;
            for (const p of curled.at) x0.push(toWorld(p));
          }
          const f = curled ? null : flatPanelFrame(k);
          if (f) {
            const pts = piece.uv.map(([u, v]) => [f.ox + f.right[0] * u, f.oy + f.right[1] * u, Math.max(0.02, f.zc + v - f.zMean)]);
            asPiecesLocal[k] = pts;
            for (const p of pts) x0.push(toWorld(p));
          }
          if (curled) { const d = new THREE.Vector3(); outOf = curled.out.map((o) => d.set(o[0], o[1], o[2]).transformDirection(world).toArray()); }
          const n = f ? f.n : [0, -1, 0];
          facing = new THREE.Vector3(n[0], n[1], n[2]).transformDirection(world).toArray();
        }
        const pieceWedge = pieceWedges(wedges, shell.tris, piece, k);
        for (let i = 0; i < piece.uv.length; i++) {
          const g = piece.points[i];
          mass.push(0);
          if (g >= 0) { (copies.get(g) ?? copies.set(g, []).get(g)!).push(base + i); (copyWedge.get(g) ?? copyWedge.set(g, []).get(g)!).push(pieceWedge[i]); }
        }
        particleOf = (local: number) => base + local;
      }
      hostPanels.push({ name: panel.name, uv: piece.uv, tris: piece.tris, particles: piece.points.map((_, i) => particleOf(i)), normal: asPieces ? (l) => outOf?.[l] ?? facing : (l) => shellNormals[piece.points[l]] });
      wornPanels.push({ name: panel.name, uv: piece.uv, tris: piece.tris, particles: piece.points, normal: (l) => shellNormals[piece.points[l]] });
      // A panel in a fabric of its own (pieceFabrics): its stretch, bending and weight that fabric's, against the garment's.
      const fab = fabricOf(panel.name), fusedTo = interfacingOf(interfacing, panel.name);
      const own = fab.material || fab.materialOverrides ? resolveClothMaterial(fabricMaterial(fab.material ?? materialName, fabrics), { ...spec.materialOverrides, ...fab.materialOverrides }) : material;
      const pm0 = fusedTo ? fused(own, fusedTo) : own;
      const lMat = liningMatFor(panel.name);
      const pm = lMat ? lined(pm0, lMat) : pm0;
      if (pm.damping !== material.damping) {
        for (let i = 0; i < piece.uv.length; i++) dampByParticle.set(particleOf(i), pm.damping);
      }
      const grainDeg = grainOf(panel.name);
      const stretch = (pm.young * pm.thickness) / (material.young * material.thickness), bendScale = clothBendRigidity(pm) / Math.max(1e-12, clothBendRigidity(material));
      const isQuiltedPanel = !asPieces && !!quilting && quilting.puff > 0 && panelQuilted(panel.name, quilting);
      const qHeights = isQuiltedPanel ? quiltVertexHeights(piece.uv, piece.outline, quilting!.pattern, quilting!.spacing, quilting!.puff) : undefined;
      if (qHeights) {
        for (let i = 0; i < piece.uv.length; i++) {
          const h = qHeights[i];
          if (h <= 0) continue;
          const p = particleOf(i);
          if (puffByParticle.has(p)) continue;
          puffByParticle.set(p, h);
          const n = shellNormals[p] ?? shellNormals[piece.points[i]] ?? [0, 0, 1];
          x0[p] = [x0[p][0] + n[0] * h, x0[p][1] + n[1] * h, x0[p][2] + n[2] * h];
        }
      }
      for (let t = 0; t < piece.tris.length; t += 3) {
        const [i, j, l] = [piece.tris[t], piece.tris[t + 1], piece.tris[t + 2]];
        const [a, b, c] = [particleOf(i), particleOf(j), particleOf(l)];
        tris.push(a, b, c);
        panelOf.push(k);
        for (const [p, q] of [[i, j], [j, l], [l, i]]) {
          const du = piece.uv[p][0] - piece.uv[q][0], dv = piece.uv[p][1] - piece.uv[q][1];
          const dh = qHeights ? qHeights[p] - qHeights[q] : 0;
          edges.add(particleOf(p), particleOf(q), Math.hypot(du, dv, dh), stretch * anisotropicEdgeScale(pm, du, dv, grainDeg));
        }
        addMass(a, b, c, flatArea(piece.uv[i], piece.uv[j], piece.uv[l]), pm.arealDensity);
      }
      // Eased cloth goes into its shorter seam evenly, its points shared: free to sit that much shorter than cut.
      if (piece.edgeEase) piece.edgeEase.forEach((e, c) => { if (e > 0) edges.setMinRatio(particleOf(piece.tris[c]), particleOf(piece.tris[c - (c % 3) + ((c + 1) % 3)]), 1 / (1 + e)); });
      if (material.bending) {
        const before = bends.quads.length / 4;
        const pressedRest = (settings.pressed || isQuiltedPanel) && !spread
          ? piece.points.map((g, i) => (isQuiltedPanel ? x0[particleOf(i)] : remesh ? toWorld(remesh.points3d[i]) : toWorld(shell.points[g])))
          : undefined;
        addBends(piece.tris, piece.uv, particleOf, bends, bendScale, pressedRest);
        // Gathered or pleated cloth keeps the set of its folds as sewn, as a seam
        // keeps its modelled curve (addSeamBends): resting flat, a spread piece
        // never came to rest (a woven skirt gathered 2x still moved 120 mm/s
        // after 5 s, its hem flapping; bending solved every pass, 170 mm/s; with
        // no bending it settled in folds), the one-pass bending fighting rigid
        // stretch wherever cloth is bent far from its rest. Laid out as pieces,
        // the same folds (as it would be worn).
        if (spread) {
          const localOf = new Map(piece.points.map((_, l) => [particleOf(l), l]));
          for (let q = before; q < bends.quads.length / 4; q++) {
            let vx = 0, vy = 0, vz = 0, kept = 0;
            for (let j = 0; j < 4; j++) { const l = localOf.get(bends.quads[4 * q + j])!, p = spread.start[l], kk = bends.weights[4 * q + j]; vx += kk * p[0]; vy += kk * p[1]; vz += kk * p[2]; kept += spread.set[l] / 4; }
            const mag = kept * Math.hypot(vx, vy, vz);
            bends.rest[q] = mag;
            if (mag > 1e-9) {
              const p0 = spread.start[localOf.get(bends.quads[4 * q])!], p1 = spread.start[localOf.get(bends.quads[4 * q + 1])!];
              const p2 = spread.start[localOf.get(bends.quads[4 * q + 2])!], p3 = spread.start[localOf.get(bends.quads[4 * q + 3])!];
              const e0x = p1[0] - p0[0], e0y = p1[1] - p0[1], e0z = p1[2] - p0[2];
              const d12x = p2[0] - p3[0], d12y = p2[1] - p3[1], d12z = p2[2] - p3[2];
              const hx = e0y * d12z - e0z * d12y, hy = e0z * d12x - e0x * d12z, hz = e0x * d12y - e0y * d12x;
              const dot = vx * hx + vy * hy + vz * hz;
              bends.sign[q] = Math.abs(dot) > 1e-18 ? (dot >= 0 ? 1 : -1) : 0;
            } else bends.sign[q] = 0;
          }
        }
      }
      addLimits(piece.tris, piece.uv, particleOf, limits, pm, grainDeg, qHeights);
      if (spread) {
        // Sewn into its seam: along it, crushed into the seam finer than the mesh; each point held to where it is sewn.
        for (const [a, b, ratio] of spread.crushed) edges.setMinRatio(particleOf(a), particleOf(b), ratio);
        if (asPieces) for (const st of spread.seamStitches) spreadStitches.push([particleOf(st.local), st.point]);
        else {
          for (const tk of spread.seamTacks) seamTackAt.push({ particle: particleOf(tk.local), group: k, a: tk.a, b: tk.b, t: tk.t, offset: tk.offset, across: tk.across });
          spreadRows.set(k, { ratio: spread.ratio, row: spread.seamRow.map(([a, b]) => [particleOf(a), particleOf(b)] as [number, number]) });
          for (const tk of spread.pressTacks) pressTackAt.push({ particle: particleOf(tk.local), tri: [particleOf(tk.tri[0]), particleOf(tk.tri[1]), particleOf(tk.tri[2])], bary: tk.bary, offset: tk.offset });
        }
      }
      const trims: ClothTrim[] = [];
      // The wearer's side this panel is on (+x their left), for which front laps over at an opening.
      const side = (remesh ? flat.points : piece.points).reduce((acc, g) => acc + (shell.points[g]?.[0] ?? 0), 0) > 0 ? 'left' : 'right';
      panelSide.push(side);
      const ids = spread ? spread.points.slice() : remesh ? remesh.flat.points.slice() : piece.points.slice();
      const localOfG = new Map<number, number>();
      ids.forEach((g, local) => { if (g >= 0) localOfG.set(g, local); });
      // In the order they run along their lines, not the piece's points: a
      // zip's tape is drawn through its run's teeth in turn, and in point
      // order it zigzagged across the front and hung loose once undone.
      for (const pl of trimList) {
        const g = pl.point;
        if (!localOfG.has(g)) continue;
        const { trim } = pl;
        // A button on an opening: its hole on the front that laps over, the button on the other;
        // with a stand, both go on the stand (sewn on below).
        const buttoned = trim.kind === 'button' && openPoints.has(g);
        if (buttoned && standWidth(trim) > 0) continue;
        if (buttoned && side === (trim.lap ?? 'right')) {
          const tr = placedTrim(pl, (q) => localOfG.get(q), 'buttonhole', (trim.size ?? TRIM_DEFAULTS.button.size) * 1.15, TRIM_DEFAULTS.buttonhole.rgba);
          if (tr) trims.push(tr);
        } else {
          // One at a point once, on the first panel it is on: a point where
          // panels meet is on each of them (a cap's crown, on its six gores),
          // and each drew one, six buttons stacked askew.
          if (trim.at) { if (pointDrawn.has(pl)) continue; pointDrawn.add(pl); }
          if (pl.sideOf !== undefined && !localOfG.has(pl.sideOf)) continue;
          const tr = placedTrim(pl, (q) => localOfG.get(q));
          if (tr && trim.kind === 'zipper' && pl.along !== undefined) tr.zip = { trim: (settings.trims ?? []).indexOf(trim), at: pl.along };
          // A zip's slider once, on the first panel its tooth is on: an
          // opening's points are on both its sides, and each drew one.
          if (tr?.end) { if (sliderDrawn.has(pl)) delete tr.end; else sliderDrawn.add(pl); }
          if (tr) trims.push(tr);
        }
      }
      if (isQuiltedPanel && quilting!.stitch) {
        trims.push(...quiltStitchTrims(piece.uv, piece.tris, quilting!.pattern, quilting!.spacing));
      }
      const tint = panel.name.startsWith('back') ? 0.85 : 1;
      let near: number[] | undefined;
      if (spread) { near = ids.slice(); for (const st of spread.seamStitches) if (near[st.local] < 0) near[st.local] = st.point; }
      cutPieces.push({ group: groups.length, name: panel.name, ids, outline: piece.outline, ...(near ? { near } : {}) });
      groups.push({
        name: `${name}__${panel.name}`, rgba: fab.rgba ?? shade(colour, tint), ...(fab.rgba ? {} : { tint }), material: fab.material ?? materialName, ...(fusedTo ? { interfacing: fusedTo } : {}),
        particles: piece.points.map((_, i) => particleOf(i)), tris: piece.tris.slice(),
        flat: {
          uv: piece.uv.map(([u, v]) => [u, v]), outline: piece.outline.slice(), strain95: piece.strain95, marks: trims, ...(piece.darts ? { darts: piece.darts.map((l) => l.slice()) } : {}),
          // Still each other's mirror image: neither gathered or pleated (meshed afresh, each its own way).
          ...(mirroredOf.has(k) && !spread && !spreads[mirroredOf.get(k)!] && !unmirrored.has(k) ? { mirror: shell.panels[mirroredOf.get(k)!].name } : {}),
          ...(grainDeg ? { grain: grainDeg } : {}),
        },
        trims,
      });
    });
    // In `pieces` layout, wide adjacent flat panels angled toward the same side
    // (e.g. trouser frontL and backL at the hip) can intersect along their outer
    // edge at default PIECE_STAND_OFF: rigidly shift any crossing panels further
    // out along their outward normal until all flat panels start clear.
    const panelExtraStandOff = new Float64Array(shell.panels.length);
    if (asPieces && hostPanels.length > 1) {
      const partOwner = new Int32Array(x0.length).fill(-1);
      hostPanels.forEach((hp, k) => { for (const p of hp.particles) partOwner[p] = k; });
      const um = untangleMesh(x0.length, Int32Array.from(tris), []);
      for (let pass = 0; pass < 16; pass++) {
        const X = Float64Array.from(x0.flat());
        const cx = findCrossings(X, um);
        if (!cx.length) break;
        const push = new Set<number>();
        for (const c of cx) {
          const ka = partOwner[c.a], kt = partOwner[tris[3 * c.t]];
          if (ka >= 0 && !curledPanels.has(ka)) push.add(ka);
          if (kt >= 0 && !curledPanels.has(kt)) push.add(kt);
        }
        if (!push.size) break;
        for (const k of push) {
          panelExtraStandOff[k] += 0.025;
          hostPanels[k].particles.forEach((p, l) => {
            const n = hostPanels[k].normal(l);
            x0[p][0] += n[0] * 0.025;
            x0[p][1] += n[1] * 0.025;
            x0[p][2] += n[2] * 0.025;
          });
        }
      }
    }
    {
      const lines = [
        ...shell.seams.map((sm) => ({ name: sm.name, path: sm.path, sewn: !sm.open, ...(sm.open ? { open: true } : {}) })),
        ...shell.edges.map((e) => ({ name: e.name, path: e.path, sewn: false })),
      ];
      const classified = cutEdges(cutPieces, lines);
      cutPieces.forEach((c, i) => { const f = groups[c.group].flat; if (f) { f.ids = c.ids; f.edges = classified[i]; } });
    }
    // Area-scattered trims (Poisson-disk sampling in flat UV space per panel).
    if (settings.trims?.some((tr) => tr.scatter)) {
      const scattered = scatterTrimsOnPanels(hostPanels, x0, settings.trims, TRIM_DEFAULTS, form.bodyForm, toWorld);
      for (const [pIdx, list] of scattered) {
        const grp = groups[cutPieces[pIdx].group];
        (grp.trims ??= []).push(...list);
      }
    }
    // A spread piece hangs from the seam it is tacked to, whose points no
    // longer share its triangles' mass: half of each tacked point's mass is
    // carried on the seam, as a shared point's would be. Without, the slivers
    // along a seam (a few milligrams) took the skirt's pull and their edges
    // stood at twice their length.
    // Each held to the triangle across its seam edge, as meshed (the panel across may be spread too).
    const triOfEdge = new Map<string, [number, number, number][]>();
    for (let t = 0; t < tris.length; t += 3) for (let e = 0; e < 3; e++) {
      const a = tris[t + e], b = tris[t + ((e + 1) % 3)], kk = a < b ? `${a},${b}` : `${b},${a}`;
      (triOfEdge.get(kk) ?? triOfEdge.set(kk, []).get(kk)!).push([tris[t], tris[t + 1], tris[t + 2]]);
    }
    const seamTacked = new Set<number>();
    for (const st of seamTackAt) {
      const own = new Set(groups[st.group].particles);
      let tri = triOfEdge.get(st.a < st.b ? `${st.a},${st.b}` : `${st.b},${st.a}`)?.find((tr) => !tr.some((q) => own.has(q) && q !== st.a && q !== st.b));
      let bary = tri?.map((q) => (q === st.a ? 1 - st.t : q === st.b ? st.t : 0)) as [number, number, number] | undefined;
      // Fuller cloth both sides of one seam (release tucks above a gathered
      // skirt): the fuller is held to the other's points along the seam, the
      // nearest edge of them to where it is sewn; the other holds to nothing itself.
      const other = spreadRows.get(st.across);
      if (other) {
        if (other.ratio > spreadRows.get(st.group)!.ratio || (other.ratio === spreadRows.get(st.group)!.ratio && st.across < st.group)) continue;
        const at = [0, 1, 2].map((c) => (1 - st.t) * x0[st.a][c] + st.t * x0[st.b][c]);
        let best = Infinity;
        for (const [p, q] of other.row) {
          const d = [0, 1, 2].map((c) => x0[q][c] - x0[p][c]), l2 = d[0] ** 2 + d[1] ** 2 + d[2] ** 2 || 1e-18;
          const u = Math.max(0, Math.min(1, ((at[0] - x0[p][0]) * d[0] + (at[1] - x0[p][1]) * d[1] + (at[2] - x0[p][2]) * d[2]) / l2));
          const gap = Math.hypot(at[0] - x0[p][0] - u * d[0], at[1] - x0[p][1] - u * d[1], at[2] - x0[p][2] - u * d[2]);
          const tr = triOfEdge.get(p < q ? `${p},${q}` : `${q},${p}`)?.[0];
          if (gap < best && tr) { best = gap; tri = tr; bary = tr.map((r) => (r === p ? 1 - u : r === q ? u : 0)) as [number, number, number]; }
        }
      }
      if (!tri || !bary) continue;
      // Held as far off it as it starts: the edge nearest may be any of the
      // other's layers there (a tuck's, one of them turned back under), and an
      // offset from the seam held it through the layers over that one.
      let offset = st.offset;
      if (other) {
        const [A, B, C] = tri.map((q) => x0[q]), P = x0[st.particle];
        const u = [B[0] - A[0], B[1] - A[1], B[2] - A[2]], v = [C[0] - A[0], C[1] - A[1], C[2] - A[2]];
        const nn = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]], nl = Math.hypot(nn[0], nn[1], nn[2]);
        if (nl > 1e-18) offset = [0, 1, 2].reduce((acc, c) => acc + (P[c] - (bary![0] * A[c] + bary![1] * B[c] + bary![2] * C[c])) * nn[c], 0) / nl;
      }
      const tk = { particle: st.particle, tri, bary, offset }, moved = mass[tk.particle] / 2;
      tacks.push(tk);
      seamTacked.add(tk.particle);
      mass[tk.particle] -= moved;
      for (let c = 0; c < 3; c++) mass[tk.tri[c]] += moved * tk.bary[c];
    }
    // A seam-row particle already held to the opposing panel by a seamTack
    // should not also carry a competing pressTack to its own under-layer.
    for (const tk of pressTackAt) if (!seamTacked.has(tk.particle)) tacks.push(tk);
    // Boning along its lines, resting as modelled; drawn on the pieces as channels.
    const rodRuns: number[][] = [];
    for (const rod of settings.rods ?? []) {
      const rodZ = rod.z ? resolveGarmentHeightRange(rod.z, form.bodyForm!) : undefined;
      const rodLo = rodZ ? Math.min(rodZ[0], rodZ[1]) : -Infinity;
      const rodHi = rodZ ? Math.max(rodZ[0], rodZ[1]) : Infinity;
      for (const line of chainLineRuns([...shell.edges, ...shell.seams, ...(shell.marks ?? [])], rod.along)) {
        // Cut to its heights: the stretches of the line between them.
        const inside = (p: number) => !rodZ || (shell.points[p][2] >= rodLo && shell.points[p][2] <= rodHi);
        const pieces: { run: number[]; closed: boolean }[] = [];
        if (line.run.every(inside)) pieces.push(line);
        else {
          let cur: number[] = [];
          for (const p of line.run) { if (inside(p)) cur.push(p); else { if (cur.length > 1) pieces.push({ run: cur, closed: false }); cur = []; } }
          if (cur.length > 1) pieces.push({ run: cur, closed: false });
        }
        for (const { run, closed } of pieces) {
          const particles = run.map((p) => (asPieces ? copies.get(p)![0] : p));
          addRod(rods, particles, closed, (a, b) => edges.getLen(a, b) ?? Math.hypot(x0[a][0] - x0[b][0], x0[a][1] - x0[b][1], x0[a][2] - x0[b][2]), x0, rod, mass);
          rodRuns.push(closed ? [...particles, particles[0]] : particles);
        }
      }
    }
    if (rodRuns.length) for (const grp of groups) { const lines = rodLines(grp.particles, rodRuns); if (lines.length && grp.flat) grp.flat.lines = lines; }
    if (asPieces) {
      for (const [p, g] of spreadStitches) { const to = copies.get(g)?.[0]; if (to !== undefined) addStitch(p, to, sewTime); }
      // An open point's copies sewn only to the others on their side of the cut.
      for (const [g, list] of copies.entries()) {
        const ks = copyWedge.get(g)!, last = new Map<number, number>();
        list.forEach((p, i) => {
          const w = openPoints.has(g) ? ks[i] : 0, prev = last.get(w);
          if (prev !== undefined) addStitch(prev, p, sewTime);
          last.set(w, p);
        });
      }
    } else if (material.bending) {
      addSeamBends(x0, tris, bends, bends, settings.pressed ? 2 : 1);
    }
    {
      const lineParticle = (g: number) => (asPieces ? copies.get(g)?.[0] : g);
      if (asPieces) {
        wornPosByLineParticle = new Map();
        for (const [g, list] of copies) {
          if (list.length) {
            const w = toWorld(shell.points[g]);
            wornPosByLineParticle.set(list[0], [w[0], w[1], w[2]]);
          }
        }
      }
      garmentLines = [...shell.edges, ...shell.seams, ...(shell.marks ?? [])].flatMap((l) => {
        const a = lineParticle(l.path[0]), b = lineParticle(l.path[1]);
        return a !== undefined && b !== undefined && a !== b ? [{ name: l.name, path: [a, b] }] : [];
      });
    }
    // Fastened buttons, buckles or a zip along an open seam hold the two sides together.
    // Each point a fastening sits at or between (a zip's teeth fall between the line's points).
    // Only where it is done up (a zip undone at the neck stands open there).
    // A zip's pairs, all along it, done up or not: shut and opened as the
    // scene runs, by its slider (ClothModel.zips); each point as far up as
    // the lowest tooth on it.
    const fastenAt = new Map<number, GarmentTrim>(), zipAt = new Map<GarmentTrim, Map<number, number>>();
    for (const pl of trimList) {
      if (pl.trim.kind === 'zipper') {
        const at = zipAt.get(pl.trim) ?? zipAt.set(pl.trim, new Map()).get(pl.trim)!, up = pl.along ?? 0;
        for (const g of pl.toward !== undefined ? [pl.point, pl.toward] : [pl.point]) at.set(g, Math.min(up, at.get(g) ?? Infinity));
        continue;
      }
      if (!pl.closed || (pl.trim.kind !== 'button' && pl.trim.kind !== 'buckle')) continue;
      fastenAt.set(pl.point, pl.trim);
    }
    /** The particle each wedge round an open point has: worn, its own; as pieces, the first copy of it on a panel in that wedge. */
    const wedgeParticles = (g: number): Map<number, number> => {
      if (!asPieces) return wedgeParticle.get(g) ?? new Map();
      const out = new Map<number, number>(), ks = copyWedge.get(g) ?? [];
      (copies.get(g) ?? []).forEach((p, i) => { const w = ks[i]; if (!out.has(w)) out.set(w, p); });
      return out;
    };
    /** The copies facing each other across the cut at an open point, to fasten (each pair once). */
    const pairsOf = (g: number): [number, number, number][] => {
      if (!openPoints.has(g)) return [];
      const at = wedgeParticles(g), out: [number, number, number][] = [];
      for (const [a, b] of wedges.across.get(g) ?? []) {
        const p1 = at.get(a), p2 = at.get(b);
        if (p1 !== undefined && p2 !== undefined && p1 !== p2) out.push([p1, p2, asPieces ? sewTime : 0]);
      }
      return out;
    };
    for (const [g] of fastenAt) for (const pr of pairsOf(g)) addStitch(pr[0], pr[1], pr[2]);
    for (const [trim, at] of zipAt) {
      const z: ClothZip = { trim: (settings.trims ?? []).indexOf(trim), pairs: [], at: [], sew: [], fastened: doneUp(trim) };
      for (const [g, up] of [...at].sort((p, q) => p[1] - q[1])) {
        const pr = pairsOf(g)[0];
        if (pr) { z.pairs.push(pr[0], pr[1]); z.at.push(up); z.sew.push(pr[2]); }
      }
      if (z.at.length) zips.push(z);
    }
    // An opening left undone laps: the front that laps over (`lap`, default
    // the right) is started a fabric's thickness outside the other along it,
    // as the button stand's edge is. Both copies of a point started in one
    // place, the two fronts' edges lay in each other's surface, and the
    // first settle pushed each through the other wherever they met (28
    // crossings down a leather jacket's open zip). Where it is done up the
    // two are sewn shut edge to edge, and stay together.
    if (!asPieces) {
      const lap = (settings.trims ?? []).find((t) => t.lap)?.lap ?? 'right';
      const lapOff = Math.max(LAP_OFF, stackLayerOffset(material.thickness));
      for (const [g, at] of wedgeParticle) {
        if (fastenAt.has(g) || at.size < 2) continue;
        const by = wedgePanel.get(g)!, n = shellNormals[g];
        const w = [...at.keys()].find((q) => panelSide[by.get(q)!] === lap);
        if (w === undefined || !n) continue;
        const over = at.get(w)!;
        for (let c = 0; c < 3; c++) x0[over][c] += lapOff * n[c];
      }
    }
    // Where an opening is not done up, its two sides start a hair apart, each
    // drawn into its own panel: copies of one point on top of each other met
    // at every look of continuous collision (clothCcd), which could not part
    // them and held the cloth round them still (a puffer's front, undone at
    // the neck).
    if (!asPieces) {
      const into = new Map<number, number[]>();
      for (const [g, at] of wedgeParticle) if (!fastenAt.has(g) && at.size > 1) for (const p of at.values()) into.set(p, [0, 0, 0]);
      if (into.size) {
        for (let t = 0; t < tris.length; t += 3) for (let q = 0; q < 3; q++) {
          const acc = into.get(tris[t + q]);
          if (!acc) continue;
          const p = x0[tris[t + q]];
          for (let c = 0; c < 3; c++) acc[c] += (x0[tris[t]][c] + x0[tris[t + 1]][c] + x0[tris[t + 2]][c]) / 3 - p[c];
        }
        for (const [p, acc] of into) {
          const l = Math.hypot(acc[0], acc[1], acc[2]);
          if (l > 1e-12) for (let c = 0; c < 3; c++) x0[p][c] += (acc[c] / l) * (OPEN_GAP / 2);
        }
      }
    }
    // Lined: the lining and facings cut from the panels (garmentLining), each a
    // little inside the shell (where its opening's two sides start parted, so
    // a facing either side of an opening is held to its own), the facings held to it all over and the lining
    // along its edges, its own seams sewn where its points are one.
    // Lining and facing points held to the shell, seated again once all that
    // moves the shell's points has (a button stand raises the lapping front's
    // edge after they are cut).
    let reseatHeld = () => {};
    if (lining) {
      const lineNames = [...shell.edges, ...shell.seams].map((l) => l.name);
      for (const f of lining.faced ?? []) if (!lineNames.some((l) => linePicks(l, f))) warnings.push(`lining.faced '${f}' names no line of this garment (its lines: ${[...new Set(lineNames)].sort().join(', ')}).`);
      const t = material.thickness;
      const liningDepth = liningStart(t);
      const panelWedges: number[][] = [];
      const keyOf = (k: number, local: number) => {
        const g = flats[k].points[local];
        return openPoints.has(g) ? `${g}w${(panelWedges[k] ??= pieceWedges(wedges, shell.tris, flats[k], k))[local]}` : `${g}`;
      };
      // Measured on the cloth as cut, where a piece was redrawn: its turn-ups and facings from its edges as drawn.
      const stretchOf = redrawnStretch.size ? (a: number, b: number) => redrawnStretch.get(a < b ? `${a},${b}` : `${b},${a}`) ?? 1 : undefined;
      const cut = liningPieces(stretchOf ? { ...shell, stretchOf } : shell, flats, keyOf, {
        facing: lining.facing, faced: lining.faced, turnUp: lining.turnUp, jump: lining.jump,
        ease: lining.ease ?? (quilting ? 0 : 2 * Math.PI * liningDepth),
      }, mirroredOf);
      if (compositeLining) {
        // Composite two-sided shell: emit pattern-only lining & facing groups (100% 2D pattern & BOM parity, zero colliding duplicate mesh).
        for (const piece of cut.pieces) {
          const panelName = shell.panels[piece.panel].name;
          const fab = { ...(piece.role === 'facing' ? fabricOf(panelName) : {}), ...fabricOf(piece.name) };
          const matName: FabricName = fab.material ?? (piece.role === 'lining' ? lining.material : (fabricOf(panelName).material ?? materialName));
          const grainDeg = settings.pieceGrains && Object.hasOwn(settings.pieceGrains, piece.name) ? settings.pieceGrains[piece.name] : grainOf(panelName);
          const own = fab.rgba;
          groups.push({
            name: `${name}__${piece.name}`, role: piece.role,
            rgba: own ?? (piece.role === 'lining' ? lining.rgba : shade(colour, 1)), ...(own || piece.role === 'lining' ? {} : { tint: 1 }),
            material: matName, particles: [], tris: [],
            flat: { uv: piece.uv.map(([u, v]) => [u, v]), outline: piece.outline.slice(), strain95: piece.strain95, ids: piece.ids.slice(), edges: piece.edges.map((e) => ({ ...e })), ...(piece.mirror ? { mirror: piece.mirror } : {}), ...(grainDeg ? { grain: grainDeg } : {}) },
            ...(piece.role === 'lining' && lining.pattern ? { pattern: lining.pattern } : {}),
            trims: [],
          });
        }
      } else {
        // The shell's triangles, by panel, as particles: what each point is held to.
        const hostTris = hostPanels.map((hp) => hp.tris.map((l) => hp.particles[l]));
        const normalOfParticle = new Map<number, number[]>();
        hostPanels.forEach((hp) => hp.particles.forEach((p, l) => { if (!normalOfParticle.has(p)) normalOfParticle.set(p, hp.normal(l)); }));
        const normalOf = (p: number) => normalOfParticle.get(p) ?? [0, 0, 1];
        const nWorld = new THREE.Vector3();
        const particleOfKey = new Map<string, number>(), heldAt = new Map<number, ClothTack>();
        const liningGroupStart = groups.length;
        const copiesOfKey = new Map<string, number[]>();
        const frames = new Map<number, ReturnType<typeof flatPanelFrame>>();
        const frameOf = (k: number) => frames.get(k) ?? frames.set(k, flatPanelFrame(k, panelExtraStandOff[k])).get(k)!;
        // Laid out as pieces: each panel's copies of a shell point (two on a seam it is sewn to itself along), and where on it as laid a point cut from between two lies.
        const shellCopies = asPieces ? hostPanels.map((_, k) => {
          const out = new Map<number, number[]>();
          wornPanels[k].particles.forEach((g, l) => { if (g >= 0) (out.get(g) ?? out.set(g, []).get(g)!).push(l); });
          return out;
        }) : [];
        /** Flat with panel `k` as laid out, at `uv` of its piece, `depth` inside it. */
        const flatAt = (k: number, [u, v]: [number, number], depth: number) => {
          const f = frameOf(k);
          return toWorld([f.ox - f.n[0] * depth + f.right[0] * u, f.oy - f.n[1] * depth + f.right[1] * u, Math.max(0.02, f.zc + v - f.zMean)]);
        };
        /**
         * On panel `k` as laid out, between its copies of shell points a and b,
         * and the particle nearer: those nearest `uv` on its flat piece (a seam
         * it is sewn to itself along has two, its width apart).
         */
        const laidAt = (k: number, [ga, gb, tt]: [number, number, number], [u, v]: [number, number]): { at: number[]; by: number } | undefined => {
          const hp = hostPanels[k];
          let best: { at: number[]; by: number } | undefined, bd = Infinity;
          for (const la of shellCopies[k].get(ga) ?? []) for (const lb of shellCopies[k].get(gb) ?? []) {
            const A = hp.uv[la], B = hp.uv[lb], mu = A[0] + (B[0] - A[0]) * tt, mv = A[1] + (B[1] - A[1]) * tt;
            const d = (A[0] - B[0]) ** 2 + (A[1] - B[1]) ** 2 + (mu - u) ** 2 + (mv - v) ** 2;
            if (d >= bd) continue;
            const a = hp.particles[la], b = hp.particles[lb];
            bd = d; best = { at: [0, 1, 2].map((c) => x0[a][c] + (x0[b][c] - x0[a][c]) * tt), by: tt < 0.5 ? a : b };
          }
          return best;
        };
        for (const piece of cut.pieces) {
          const panelName = shell.panels[piece.panel].name;
          const isQuiltedLining = !asPieces && piece.role === 'lining' && !!quilting && quilting.puff > 0 && panelQuilted(panelName, quilting);
          const fab = { ...(piece.role === 'facing' ? fabricOf(panelName) : {}), ...fabricOf(piece.name) };
          const matName: FabricName = fab.material ?? (piece.role === 'lining' ? lining.material : (fabricOf(panelName).material ?? materialName));
          const pm = resolveClothMaterial(fabricMaterial(matName, fabrics), { ...(piece.role === 'facing' ? spec.materialOverrides : {}), ...fab.materialOverrides });
          const grainDeg = settings.pieceGrains && Object.hasOwn(settings.pieceGrains, piece.name) ? settings.pieceGrains[piece.name] : grainOf(panelName);
          const stretch = (pm.young * pm.thickness) / (material.young * material.thickness), bendScale = clothBendRigidity(pm) / Math.max(1e-12, clothBendRigidity(material));
          const particles = piece.keys.map((key0, l) => {
            // Laid out as pieces, each point of each piece its own particle: a
            // key twice in one piece (a sleeve's two sides of its underarm seam)
            // is two points apart on the flat piece, sewn together as it closes.
            const key = asPieces ? `${piece.name}|${l}` : key0;
            const have = particleOfKey.get(key);
            if (have !== undefined) return have;
            const p = x0.length;
            particleOfKey.set(key, p);
            // Each key's copies, sewn to each other.
            if (asPieces) (copiesOfKey.get(key0) ?? copiesOfKey.set(key0, []).get(key0)!).push(p);
            const at = toWorld(piece.at[l]);
            nWorld.set(piece.normal[l][0], piece.normal[l][1], piece.normal[l][2]).transformDirection(world);
            // Laid out as pieces, where it is cut from on its panel as laid out.
            const flat = asPieces ? flatAt(piece.panel, piece.uv[l], liningDepth) : undefined;
            const laid = flat && laidAt(piece.panel, piece.src[l], piece.uv[l]);
            if (laid && piece.tacked[l]) {
              // Held there, a sheet's gap inside it.
              const { tack, at: held } = nearestTack([laid.at[0], laid.at[1], laid.at[2]], hostTris[piece.panel], x0, normalOf, -t, false, 0);
              heldAt.set(p, { particle: p, tri: tack.tri, bary: tack.bary, offset: tack.offset });
              x0.push(held);
            } else if (laid) {
              // Else as far inside it as it starts inside the shell worn.
              const n = normalOf(laid.by), q = laid.at;
              x0.push([q[0] - n[0] * liningDepth, q[1] - n[1] * liningDepth, q[2] - n[2] * liningDepth]);
            } else if (flat) {
              // Not on its panel as laid out (a point a gathered panel's spread left out): flat with it.
              x0.push(flat);
            } else if (isQuiltedLining) {
              // Quilted chamber: tack stitch lines tightly at -t and chamber peaks
              // (where the dome normal is flat/un-tilted) at -(t + hShell) so
              // quilted volume is held in XPBD without lateral flank distortion.
              const prof = quiltProfile(piece.uv[l][0], piece.uv[l][1], quilting!.pattern, quilting!.spacing);
              if (piece.tacked[l] || prof <= 0.25 || prof >= 0.75) {
                const probe = nearestTack([at[0], at[1], at[2]], hostTris[piece.panel], x0, normalOf, 0, false, 0);
                const hShell = piece.tacked[l] ? 0 : probe.tack.tri.reduce((acc, q, j) => acc + probe.tack.bary[j] * (puffByParticle.get(q) ?? 0), 0);
                const qOff = -(t + hShell);
                const n = [0, 1, 2].map((c) => probe.tack.tri.reduce((acc, q, j) => acc + probe.tack.bary[j] * normalOf(q)[c], 0));
                const nl = Math.hypot(n[0], n[1], n[2]) || 1;
                const held = [0, 1, 2].map((c) => probe.at[c] + (n[c] / nl) * qOff);
                heldAt.set(p, { particle: p, tri: probe.tack.tri, bary: probe.tack.bary, offset: qOff });
                x0.push(held);
              } else {
                const dep = liningDepth * piece.inset[l];
                x0.push([at[0] - nWorld.x * dep, at[1] - nWorld.y * dep, at[2] - nWorld.z * dep]);
              }
            } else if (piece.tacked[l]) {
              // Held inside the shell where it lies: the sheets' gap in from it.
              const { tack, at: held } = nearestTack([at[0], at[1], at[2]], hostTris[piece.panel], x0, normalOf, -t, false, 0);
              heldAt.set(p, { particle: p, tri: tack.tri, bary: tack.bary, offset: tack.offset });
              x0.push(held);
            } else { const dep = liningDepth * piece.inset[l]; x0.push([at[0] - nWorld.x * dep, at[1] - nWorld.y * dep, at[2] - nWorld.z * dep]); }
            mass.push(0);
            shellNormals.push(nWorld.toArray());
            return p;
          });
          const particleOf = (l: number) => particles[l];
          if (pm.damping !== material.damping) {
            for (const p of particles) dampByParticle.set(p, pm.damping);
          }
          for (let q = 0; q < piece.tris.length; q += 3) {
            const [i, j, l] = [piece.tris[q], piece.tris[q + 1], piece.tris[q + 2]];
            tris.push(particleOf(i), particleOf(j), particleOf(l));
            panelOf.push(piece.panel);
            for (const [a, b] of [[i, j], [j, l], [l, i]]) {
              const du = piece.uv[a][0] - piece.uv[b][0], dv = piece.uv[a][1] - piece.uv[b][1];
              edges.add(particleOf(a), particleOf(b), Math.hypot(du, dv), stretch * anisotropicEdgeScale(pm, du, dv, grainDeg));
            }
            addMass(particleOf(i), particleOf(j), particleOf(l), flatArea(piece.uv[i], piece.uv[j], piece.uv[l]), pm.arealDensity);
          }
          if (material.bending) addBends(piece.tris, piece.uv, particleOf, bends, bendScale);
          addLimits(piece.tris, piece.uv, particleOf, limits, pm, grainDeg);
          const own = fab.rgba;
          groups.push({
            name: `${name}__${piece.name}`, role: piece.role,
            rgba: own ?? (piece.role === 'lining' ? lining.rgba : shade(colour, 1)), ...(own || piece.role === 'lining' ? {} : { tint: 1 }),
            material: matName, particles, tris: piece.tris.slice(),
            flat: { uv: piece.uv.map(([u, v]) => [u, v]), outline: piece.outline.slice(), strain95: piece.strain95, ids: piece.ids.slice(), edges: piece.edges.map((e) => ({ ...e })), ...(piece.mirror ? { mirror: piece.mirror } : {}), ...(grainDeg ? { grain: grainDeg } : {}) },
            ...(piece.role === 'lining' && lining.pattern ? { pattern: lining.pattern } : {}),
            trims: [],
          });
        }
        tacks.push(...heldAt.values());
        reseatHeld = () => {
          for (const h of heldAt.values()) {
            const n = [0, 1, 2].map((c) => h.tri.reduce((acc, q, j) => acc + h.bary[j] * normalOf(q)[c], 0)), nl = Math.hypot(n[0], n[1], n[2]) || 1;
            for (let c = 0; c < 3; c++) x0[h.particle][c] = h.tri.reduce((acc, q, j) => acc + h.bary[j] * x0[q][c], 0) + (n[c] / nl) * h.offset;
          }
        };
        if (asPieces) for (const list of copiesOfKey.values()) for (let q = 1; q < list.length; q++) addStitch(list[q - 1], list[q], sewTime);
        if (!asPieces) {
          const atFastened = new Map<number, number[]>();
          cut.pieces.forEach((piece, pi) => {
            if (piece.role !== 'facing') return;
            piece.src.forEach(([ga, gb], l) => { if (ga === gb && openPoints.has(ga) && fastenAt.has(ga)) (atFastened.get(ga) ?? atFastened.set(ga, []).get(ga)!).push(groups[liningGroupStart + pi].particles[l]); });
          });
          for (const list of atFastened.values()) { const u = [...new Set(list)]; for (let q = 1; q < u.length; q++) addStitch(u[q - 1], u[q], 0); }
        }
      }
      // The shell's edges the lining and facings are sewn to: along a faced line by its points, at a turn-up the whole line on that panel.
      for (const j of cut.joins) {
        const f = groups[cutPieces[j.panel].group].flat;
        if (!f?.edges || !f.ids) continue;
        const m = f.outline.length;
        f.edges = f.edges.map((e, k) => {
          const a = f.ids![f.outline[k]], b = f.ids![f.outline[(k + 1) % m]];
          const hit = j.pair ? (a === j.pair[0] && b === j.pair[1]) || (a === j.pair[1] && b === j.pair[0]) : !e.sewn && e.line === j.line;
          if (!hit && !(j.line && e.turnUp && e.line === j.line)) return e;
          return { ...e, sewn: true, to: [...new Set([...(e.to ?? []), j.to])], ...(j.line ? { turnUp: true } : {}) };
        });
      }
      // Its seams bend as modelled, as the garment's do.
      if (!compositeLining && material.bending && !asPieces) addSeamBends(x0, tris, bends, bends);
    }
    // Elastic in its casings along the garment's lines (mapped onto each panel's contiguous edge particles when laid out as pieces).
    const copiesOnPanel = asPieces ? hostPanels.map((hp, k) => {
      const m = new Map<number, number[]>();
      const src = cutPieces[k]?.near ?? wornPanels[k].particles;
      src.forEach((g, l) => { if (g >= 0) (m.get(g) ?? m.set(g, []).get(g)!).push(hp.particles[l]); });
      return m;
    }) : [];
    const addShellElasticRun = (run0: number[], closed: boolean, cfg: { ratio?: number; length?: number; stiffness?: number }) => {
      if (!asPieces) {
        addElasticRun(run0, closed, cfg);
        return;
      }
      if (run0.length < 2) return;
      let run = run0;
      if (closed) {
        const splitIdx = run0.findIndex((g) => (copies.get(g)?.length ?? 0) !== 1);
        if (splitIdx > 0) run = [...run0.slice(splitIdx), ...run0.slice(0, splitIdx)];
      }
      const nSeg = closed ? run.length : run.length - 1;
      const findSeg = (k: number, ga: number, gb: number, mustA?: number): [number, number] | null => {
        const as = mustA !== undefined ? [mustA] : (copiesOnPanel[k].get(ga) ?? []);
        const bs = copiesOnPanel[k].get(gb) ?? [];
        for (const pa of as) for (const pb of bs) {
          if (pa !== pb && edges.getLen(pa, pb) !== undefined) return [pa, pb];
        }
        return null;
      };
      const rawRuns: number[][] = [];
      let curK = -1;
      let curRun: number[] = [];
      for (let s = 0; s < nSeg; s++) {
        const ga = run[s], gb = run[(s + 1) % run.length];
        if (curK >= 0 && curRun.length > 0) {
          const cont = findSeg(curK, ga, gb, curRun[curRun.length - 1]);
          if (cont) { curRun.push(cont[1]); continue; }
        }
        if (curRun.length >= 2) rawRuns.push(curRun);
        curRun = [];
        curK = -1;
        for (let k = 0; k < hostPanels.length; k++) {
          const seg = findSeg(k, ga, gb);
          if (seg) { curK = k; curRun = [seg[0], seg[1]]; break; }
        }
        if (curK < 0) {
          // Fallback for mark lines or spread seams whose adjacent shell points aren't direct mesh edges
          // (bounded to 2.5 * spacing so we never bridge opposite edges of a cut-open cylindrical panel).
          const maxMarkStep = 2.5 * (spec.spacing ?? DEFAULT_CLOTH_SPACING);
          for (let k = 0; k < hostPanels.length; k++) {
            const as = copiesOnPanel[k].get(ga), bs = copiesOnPanel[k].get(gb);
            if (as?.length && bs?.length) {
              let best: [number, number] | null = null, bd = maxMarkStep;
              for (const pa of as) for (const pb of bs) {
                if (pa === pb) continue;
                const d = dist3(x0[pa], x0[pb]);
                if (d < bd) { bd = d; best = [pa, pb]; }
              }
              if (best) { curK = k; curRun = best; break; }
            }
          }
        }
      }
      if (curRun.length >= 2) rawRuns.push(curRun);
      const subRuns = rawRuns.map((pts) => {
        const isLoop = closed && rawRuns.length === 1 && pts.length > 3 && pts[0] === pts[pts.length - 1];
        const pRun = isLoop ? pts.slice(0, -1) : pts;
        let flatLen = 0;
        for (let i = 1; i < pts.length; i++) flatLen += edges.getLen(pts[i - 1], pts[i]) ?? dist3(x0[pts[i - 1]], x0[pts[i]]);
        return { pRun, closed: isLoop, flatLen };
      }).filter((r) => r.pRun.length >= 2 && r.flatLen > 1e-6);
      const sumFlat = subRuns.reduce((acc, r) => acc + r.flatLen, 0);
      for (const r of subRuns) {
        addElasticRun(r.pRun, r.closed, cfg.length !== undefined && sumFlat > 1e-6 ? { ...cfg, length: cfg.length * (r.flatLen / sumFlat) } : cfg);
      }
    };
    for (const el of settings.elastics ?? []) for (const { run, closed } of chainLineRuns([...shell.edges, ...shell.seams, ...(shell.marks ?? [])], el.along)) addShellElasticRun(run, closed, el);
    // Sewn on: pockets, placed appliqué motifs, belts, and belt loops all use the
    // continuous 3D surface pipeline (`placeSurfacePiece` / `beltPieces`).
    const spacing = spec.spacing ?? DEFAULT_CLOTH_SPACING;
    const addOns: AddOnPiece[] = [];
    const inverseWorld = world.clone().invert(), invVecW = new THREE.Vector3();
    const fromWorld = (p: number[]) => { invVecW.set(p[0], p[1], p[2]).applyMatrix4(inverseWorld); return [invVecW.x, invVecW.y, invVecW.z]; };
    type AddOnWithRest = AddOnPiece & { pressedRest?: number[][] };
    const beltSpec: GarmentBelt | null = settings.belt ? (typeof settings.belt === 'object' ? settings.belt : {}) : null;
    const loopCount = settings.beltLoops === undefined ? (beltSpec ? 5 : 0) : typeof settings.beltLoops === 'number' ? Math.max(0, Math.round(settings.beltLoops)) : settings.beltLoops ? 5 : 0;

    // Worn-space proxy state used ONLY when `asPieces` is true to draft collars, belts, button stands,
    // `attached` pieces, `straps`, and `cords` on the 3D worn garment before laying each out flat as a cut piece.
    const wornDraft = asPieces ? (() => {
      const wX = shell.points.map(toWorld);
      const wNorms = shellNormals.map((n) => n.slice());
      const wWedgeParticle = new Map<number, Map<number, number>>();
      const wWedgePanel = new Map<number, Map<number, number>>();
      const wShellOf = new Map<number, number>();
      for (let g = 0; g < shell.points.length; g++) wShellOf.set(g, g);
      const laidOfWorn = new Map<number, { panel: number; local: number; particle: number }[]>();
      const triMap = new Map<string, { corners: [number, number, number]; laid: [number, number, number] }>();
      const triSortKey = (a: number, b: number, c: number) => [a, b, c].sort((p, q) => p - q).join(',');
      const wHostPanels: HostPanel[] = [];
      const turnDir = new THREE.Vector3();
      shell.panels.forEach((panel, k) => {
        const flat = flats[k], spread = spreads[k], remesh = remeshed[k];
        let pPts = flat.points;
        let pUv = flat.uv;
        let pTris = flat.tris;
        if (spread) {
          pPts = spread.points.map((g, l) => {
            if (g >= 0) { if (spread.own[l]) wX[g] = toWorld(spread.start[l]); return g; }
            wX.push(toWorld(spread.start[l]));
            wNorms.push(turnDir.set(spread.normal[l][0], spread.normal[l][1], spread.normal[l][2]).transformDirection(world).toArray());
            return wX.length - 1;
          });
          pUv = spread.uv;
          pTris = spread.tris;
        } else if (remesh) {
          const rNorms = vertexNormals(remesh.points3d, remesh.flat.tris, world);
          pPts = remesh.flat.points.map((g, l) => {
            if (g >= 0) return g;
            wX.push(toWorld(remesh.points3d[l]));
            wNorms.push(rNorms[l]);
            return wX.length - 1;
          });
          pUv = remesh.flat.uv;
          pTris = remesh.flat.tris;
        }
        let wParticleOf = (local: number) => pPts[local];
        if (openPoints.size) {
          const own = new Map<number, number>();
          const localWedge = pieceWedges(wedges, shell.tris, { points: pPts, tris: pTris }, k);
          pPts.forEach((g, local) => {
            if (!openPoints.has(g)) return;
            const w = localWedge[local];
            const at = wWedgeParticle.get(g) ?? wWedgeParticle.set(g, new Map()).get(g)!;
            const by = wWedgePanel.get(g) ?? wWedgePanel.set(g, new Map()).get(g)!;
            if (!at.has(w)) {
              if (!at.size) at.set(w, g);
              else {
                const wp = wX.length;
                at.set(w, wp);
                wX.push(wX[g].slice());
                wNorms.push(wNorms[g].slice());
                wShellOf.set(wp, g);
              }
              by.set(w, k);
            }
            if (at.get(w) !== g) own.set(local, at.get(w)!);
          });
          if (own.size) wParticleOf = (local: number) => own.get(local) ?? pPts[local];
        }
        const wParticles = pPts.map((_, l) => wParticleOf(l));
        wHostPanels.push({ name: panel.name, uv: pUv, tris: pTris, particles: wParticles, normal: (l) => wNorms[wParticles[l]] });
        wParticles.forEach((wp, l) => {
          (laidOfWorn.get(wp) ?? laidOfWorn.set(wp, []).get(wp)!).push({ panel: k, local: l, particle: hostPanels[k].particles[l] });
        });
        for (let t = 0; t < pTris.length; t += 3) {
          const la = pTris[t], lb = pTris[t + 1], lc = pTris[t + 2];
          const wa = wParticles[la], wb = wParticles[lb], wc = wParticles[lc];
          const key = triSortKey(wa, wb, wc);
          if (!triMap.has(key)) triMap.set(key, { corners: [wa, wb, wc], laid: [hostPanels[k].particles[la], hostPanels[k].particles[lb], hostPanels[k].particles[lc]] });
        }
        // Also index raw unsplit shell triangles for `beltPieces` (which queries `shell.tris` on `shell.points`).
        for (const stIdx of panel.tris) {
          const ga = shell.tris[3 * stIdx], gb = shell.tris[3 * stIdx + 1], gc = shell.tris[3 * stIdx + 2];
          const key = triSortKey(ga, gb, gc);
          if (triMap.has(key)) continue;
          const la = wornPanels[k].particles.indexOf(ga), lb = wornPanels[k].particles.indexOf(gb), lc = wornPanels[k].particles.indexOf(gc);
          if (la >= 0 && lb >= 0 && lc >= 0) {
            triMap.set(key, { corners: [ga, gb, gc], laid: [hostPanels[k].particles[la], hostPanels[k].particles[lb], hostPanels[k].particles[lc]] });
          }
        }
      });
      // Apply open-seam lap offset and hair gap on `wX` matching worn mode.
      const wFastenAt = new Set<number>();
      for (const pl of trimList) if (pl.closed && (pl.trim.kind === 'button' || pl.trim.kind === 'buckle')) wFastenAt.add(pl.point);
      const lap = (settings.trims ?? []).find((t) => t.lap)?.lap ?? 'right';
      const lapOff = Math.max(LAP_OFF, stackLayerOffset(material.thickness));
      for (const [g, at] of wWedgeParticle) {
        if (wFastenAt.has(g) || at.size < 2) continue;
        const by = wWedgePanel.get(g)!, n = shellNormals[g];
        const w = [...at.keys()].find((q) => panelSide[by.get(q)!] === lap);
        if (w === undefined || !n) continue;
        const over = at.get(w)!;
        for (let c = 0; c < 3; c++) wX[over][c] += lapOff * n[c];
      }
      const wTris = shell.tris.map((g, c) => {
        const w = wedges.wedgeOfTri.get(g)?.get(Math.floor(c / 3));
        return w === undefined ? g : wWedgeParticle.get(g)?.get(w) ?? g;
      });
      const into = new Map<number, number[]>();
      for (const [g, at] of wWedgeParticle) if (!wFastenAt.has(g) && at.size > 1) for (const p of at.values()) into.set(p, [0, 0, 0]);
      if (into.size) {
        for (let t = 0; t < wTris.length; t += 3) for (let q = 0; q < 3; q++) {
          const acc = into.get(wTris[t + q]);
          if (!acc) continue;
          const p = wX[wTris[t + q]];
          for (let c = 0; c < 3; c++) acc[c] += (wX[wTris[t]][c] + wX[wTris[t + 1]][c] + wX[wTris[t + 2]][c]) / 3 - p[c];
        }
        for (const [p, acc] of into) {
          const l = Math.hypot(acc[0], acc[1], acc[2]);
          if (l > 1e-12) for (let c = 0; c < 3; c++) wX[p][c] += (acc[c] / l) * (OPEN_GAP / 2);
        }
      }
      const formObstaclePts: number[][] = [];
      for (const g of bodyFormGeoms(form.bodyForm!, 'form')) {
        if (g.type !== 'mesh' || !g.vertices) continue;
        for (let i = 0; i < g.vertices.length; i += 3) formObstaclePts.push(toWorld([g.vertices[i], -g.vertices[i + 2], g.vertices[i + 1]]));
      }
      const laidParticleOf = (wp: number, adjShell?: number): number | undefined => {
        const entries = laidOfWorn.get(wp);
        if (entries?.length) {
          if (adjShell !== undefined && entries.length > 1) {
            const samePanel = entries.find((e) => wornPanels[e.panel].particles.includes(adjShell));
            if (samePanel) return samePanel.particle;
          }
          return entries[0].particle;
        }
        const g = wShellOf.get(wp) ?? wp;
        if (adjShell !== undefined) {
          for (let k = 0; k < wornPanels.length; k++) {
            const l = wornPanels[k].particles.indexOf(g);
            if (l >= 0 && wornPanels[k].particles.includes(adjShell)) return hostPanels[k].particles[l];
          }
        }
        return copies.get(g)?.[0];
      };
      const mapWornTack = (tk: AddOnPiece['tacks'][number]): AddOnPiece['tacks'][number] | null => {
        if (tk.onPiece) return tk;
        const [w0, w1, w2] = tk.tri;
        const hit = triMap.get(triSortKey(w0, w1, w2));
        if (hit) {
          const mapCorner = (w: number) => hit.laid[hit.corners[0] === w ? 0 : hit.corners[1] === w ? 1 : 2];
          return { ...tk, tri: [mapCorner(w0), mapCorner(w1), mapCorner(w2)] };
        }
        // Fallback when a panel was re-meshed by `spread`: locate in panel UV space.
        const e0 = laidOfWorn.get(w0)?.[0] ?? laidOfWorn.get(w1)?.[0] ?? laidOfWorn.get(w2)?.[0];
        if (!e0) return null;
        const k = e0.panel, wp = wHostPanels[k], hp = hostPanels[k];
        const l0 = wp.particles.indexOf(w0), l1 = wp.particles.indexOf(w1), l2 = wp.particles.indexOf(w2);
        if (l0 < 0 || l1 < 0 || l2 < 0) return null;
        const qUv = [0, 1].map((c) => tk.bary[0] * wp.uv[l0][c] + tk.bary[1] * wp.uv[l1][c] + tk.bary[2] * wp.uv[l2][c]);
        const loc = locateFlat(hp, qUv);
        const ids: [number, number, number] = [hp.particles[hp.tris[loc.t]], hp.particles[hp.tris[loc.t + 1]], hp.particles[hp.tris[loc.t + 2]]];
        return { ...tk, tri: ids, bary: loc.bary };
      };
      const priorLaidObstacles: number[][] = [];
      const wornAddOns: AddOnPiece[] = [];

      const convertToFlatPiece = (piece: AddOnWithRest): AddOnWithRest => {
        if (piece.pressed && !piece.rest3 && !piece.pressedRest) {
          piece.pressedRest = piece.start.map((q) => q.slice());
        }
        const origStart = piece.start.map((q) => q.slice());
        // Convert `shared` seam points into `stitches` (`sew: true`) and inter-piece `joinTo`.
        const convertedStitches: NonNullable<AddOnPiece['stitches']> = [];
        if (piece.shared?.length) {
          const sharedShellByLocal = new Map<number, number>();
          for (const sh of piece.shared) {
            if (sh.particle !== undefined) sharedShellByLocal.set(sh.local, wShellOf.get(sh.particle) ?? sh.particle);
          }
          const localNbr = new Map<number, number[]>();
          for (let t = 0; t < piece.tris.length; t += 3) {
            for (let e = 0; e < 3; e++) {
              const a = piece.tris[t + e], b = piece.tris[t + ((e + 1) % 3)];
              (localNbr.get(a) ?? localNbr.set(a, []).get(a)!).push(b);
              (localNbr.get(b) ?? localNbr.set(b, []).get(b)!).push(a);
            }
          }
          for (const sh of piece.shared) {
            if (sh.piece !== undefined && sh.at !== undefined) {
              (piece.joinTo ??= []).push({ local: sh.local, piece: sh.piece, at: sh.at });
            } else if (sh.particle !== undefined) {
              const g = wShellOf.get(sh.particle) ?? sh.particle;
              let adjG: number | undefined;
              if (openPoints.has(g)) {
                for (const nb of localNbr.get(sh.local) ?? []) {
                  const cand = sharedShellByLocal.get(nb);
                  if (cand !== undefined && cand !== g) { adjG = cand; break; }
                }
              }
              const hp = laidParticleOf(sh.particle, adjG);
              if (hp !== undefined) convertedStitches.push({ local: sh.local, particle: hp, sew: true });
            }
          }
          delete piece.shared;
          delete piece.joinPanel;
          delete piece.joinPath;
        }
        for (const st of piece.stitches ?? []) {
          const hp = laidParticleOf(st.particle);
          if (hp !== undefined) convertedStitches.push({ local: st.local, particle: hp, sew: true });
        }
        piece.stitches = convertedStitches.length ? convertedStitches : undefined;
        // Keep sewn (`!lift`) tacks, belt waist tacks, and fastened button-stand hold-down tacks; drop unsewn drape-assist `lift` tacks.
        const keepLift = piece.source === 'belt' || piece.name.startsWith('stand_');
        piece.tacks = piece.tacks
          .filter((tk) => !tk.lift || keepLift)
          .map(mapWornTack)
          .filter((tk): tk is AddOnPiece['tacks'][number] => tk !== null);
        piece.drop = false;

        // Place initial `start` (`x0`) in a clean flat 3D frame clear of the body, host panels, and prior add-ons.
        const nV = piece.uv.length;
        const uMean = piece.uv.reduce((s, q) => s + q[0], 0) / Math.max(1, nV);
        const vMean = piece.uv.reduce((s, q) => s + q[1], 0) / Math.max(1, nV);
        let midIdx = 0, bestMidD = Infinity;
        piece.uv.forEach(([u, vv], i) => {
          const d = (u - uMean) ** 2 + (vv - vMean) ** 2;
          if (d < bestMidD) { bestMidD = d; midIdx = i; }
        });
        const wMid = origStart[midIdx] ?? [0, 0, 1];
        const wMidLocal = fromWorld(wMid);
        const formSec = bodyFormSection(form.bodyForm!, wMidLocal[2]);
        const formAxisW = toWorld([0, formSec.centreY, wMidLocal[2]]);
        const rx = wMid[0] - formAxisW[0], ry = wMid[1] - formAxisW[1], rl = Math.hypot(rx, ry);
        const nHoriz = rl > 0.01 ? [rx / rl, ry / rl, 0] : [0, -1, 0];
        const e1 = [-nHoriz[1], nHoriz[0], 0]; // e1 x [0,0,1] = nHoriz

        const attachPts: { u: number; v: number; pos: number[] }[] = [];
        for (const st of piece.stitches ?? []) {
          if (x0[st.particle]) attachPts.push({ u: piece.uv[st.local][0], v: piece.uv[st.local][1], pos: x0[st.particle] });
        }
        for (const tk of piece.tacks) {
          if (tk.onPiece) {
            const underPc = addOns.find((o) => o.name === tk.onPiece);
            if (underPc) {
              const pos = [0, 1, 2].map((c) => tk.bary[0] * underPc.start[tk.tri[0]][c] + tk.bary[1] * underPc.start[tk.tri[1]][c] + tk.bary[2] * underPc.start[tk.tri[2]][c]);
              attachPts.push({ u: piece.uv[tk.local][0], v: piece.uv[tk.local][1], pos });
            }
          } else if (x0[tk.tri[0]] && x0[tk.tri[1]] && x0[tk.tri[2]]) {
            const pos = [0, 1, 2].map((c) => tk.bary[0] * x0[tk.tri[0]][c] + tk.bary[1] * x0[tk.tri[1]][c] + tk.bary[2] * x0[tk.tri[2]][c]);
            attachPts.push({ u: piece.uv[tk.local][0], v: piece.uv[tk.local][1], pos });
          }
        }
        for (const j of piece.joinTo ?? []) {
          const other = addOns.find((o) => o.name === j.piece);
          if (other?.start[j.at]) attachPts.push({ u: piece.uv[j.local][0], v: piece.uv[j.local][1], pos: other.start[j.at] });
        }
        for (const prev of addOns) {
          for (const j of prev.joinTo ?? []) {
            if (j.piece === piece.name && prev.start[j.local] && piece.uv[j.at]) {
              attachPts.push({ u: piece.uv[j.at][0], v: piece.uv[j.at][1], pos: prev.start[j.local] });
            }
          }
        }
        const cHost = attachPts.length
          ? [0, 1, 2].map((c) => attachPts.reduce((s, a) => s + a.pos[c], 0) / attachPts.length)
          : [wMid[0] + nHoriz[0] * PIECE_STAND_OFF, wMid[1] + nHoriz[1] * PIECE_STAND_OFF, wMid[2]];
        let theta = 0;
        if (attachPts.length >= 2) {
          const uAtt = attachPts.reduce((s, a) => s + a.u, 0) / attachPts.length;
          const vAtt = attachPts.reduce((s, a) => s + a.v, 0) / attachPts.length;
          let sc = 0, ss = 0;
          for (const a of attachPts) {
            const du = a.u - uAtt, dv = a.v - vAtt;
            const dx = a.pos[0] - cHost[0], dy = a.pos[1] - cHost[1], dz = a.pos[2] - cHost[2];
            const px = dx * e1[0] + dy * e1[1], py = dz;
            sc += du * px + dv * py;
            ss += du * py - dv * px;
          }
          if (Math.hypot(sc, ss) > 1e-5) theta = Math.atan2(ss, sc);
        }
        const ct = Math.cos(theta), stt = Math.sin(theta);
        const right = [ct * e1[0], ct * e1[1], stt];
        const up = [-stt * e1[0], -stt * e1[1], ct];

        // Anchor `(uAtt, vAtt)` tangentially near `cHost` and push outward along `nHoriz` past all obstacles in the tangent box.
        const uRef = attachPts.length ? attachPts.reduce((s, a) => s + a.u, 0) / attachPts.length : uMean;
        const vRef = attachPts.length ? attachPts.reduce((s, a) => s + a.v, 0) / attachPts.length : vMean;
        const origin0 = [
          cHost[0] + right[0] * (uMean - uRef) + up[0] * (vMean - vRef),
          cHost[1] + right[1] * (uMean - uRef) + up[1] * (vMean - vRef),
          cHost[2] + right[2] * (uMean - uRef) + up[2] * (vMean - vRef),
        ];
        let p1Min = Infinity, p1Max = -Infinity, p2Min = Infinity, p2Max = -Infinity;
        const rawPts = piece.uv.map(([u, vv]) => {
          const du = u - uMean, dv = vv - vMean;
          const p = [origin0[0] + right[0] * du + up[0] * dv, origin0[1] + right[1] * du + up[1] * dv, origin0[2] + right[2] * du + up[2] * dv];
          const t1 = p[0] * e1[0] + p[1] * e1[1], t2 = p[2];
          if (t1 < p1Min) p1Min = t1; if (t1 > p1Max) p1Max = t1;
          if (t2 < p2Min) p2Min = t2; if (t2 > p2Max) p2Max = t2;
          return p;
        });
        const minZ = Math.min(...rawPts.map((p) => p[2]));
        const zLift = minZ < 0.02 ? 0.02 - minZ : 0;
        p2Min += zLift; p2Max += zLift;
        const pad = 0.025;
        let maxObsProj = cHost[0] * nHoriz[0] + cHost[1] * nHoriz[1] + 0.015;
        const checkObs = (obs: number[][]) => {
          for (const q of obs) {
            if (q[2] < p2Min - pad || q[2] > p2Max + pad) continue;
            const t1 = q[0] * e1[0] + q[1] * e1[1];
            if (t1 < p1Min - pad || t1 > p1Max + pad) continue;
            const proj = q[0] * nHoriz[0] + q[1] * nHoriz[1];
            if (proj > maxObsProj) maxObsProj = proj;
          }
        };
        checkObs(x0);
        checkObs(formObstaclePts);
        checkObs(priorLaidObstacles);
        const curProj = origin0[0] * nHoriz[0] + origin0[1] * nHoriz[1];
        const pushOut = maxObsProj + 0.025 - curProj;
        piece.start = rawPts.map((p) => [p[0] + nHoriz[0] * pushOut, p[1] + nHoriz[1] * pushOut, p[2] + zLift]);
        piece.facing = piece.uv.map(() => nHoriz.slice());
        for (const p of piece.start) priorLaidObstacles.push(p);
        return piece;
      };
      return { wX, wNorms, wWedgeParticle, wShellOf, wHostPanels, wTris, wornAddOns, laidParticleOf, convertToFlatPiece };
    })() : null;

    {
      const surfWedgeParticle = wornDraft ? wornDraft.wWedgeParticle : wedgeParticle;
      const surfPanels = wornDraft ? wornDraft.wHostPanels : hostPanels;
      const surfX = wornDraft ? wornDraft.wX : x0;
      const surfTris = wornDraft
        ? wornDraft.wTris
        : shell.tris.map((g, c) => { const w = wedges.wedgeOfTri.get(g)?.get(Math.floor(c / 3)); return w === undefined ? g : wedgeParticle.get(g)?.get(w) ?? g; });
      const surfShellOf = new Map<number, number>();
      for (const [g, at] of surfWedgeParticle) for (const p of at.values()) surfShellOf.set(p, g);
      const surfNormalOf = (i: number) => shellNormals[surfShellOf.get(i) ?? i];
      const pushSurfaceAddOn = (rawP: AddOnPiece) => {
        if (wornDraft) {
          wornDraft.wornAddOns.push({ ...rawP, start: rawP.start.map((q) => q.slice()), tacks: rawP.tacks.map((t) => ({ ...t })) });
          addOns.push(wornDraft.convertToFlatPiece(rawP));
        } else {
          addOns.push(rawP);
        }
      };

      for (const pk of pocketPieces(settings.pockets ?? [], surfPanels, surfX, spacing, colour, surfTris, surfNormalOf)) {
        pushSurfaceAddOn(pk);
      }
      if (settings.motifs?.length) {
        const belowMotifs = wornDraft ? wornDraft.wornAddOns : addOns;
        for (const mf of motifPieces(settings.motifs, surfPanels, surfX, spacing, form.bodyForm, toWorld, belowMotifs, surfTris, surfNormalOf)) {
          pushSurfaceAddOn(mf);
        }
      }
      if (beltSpec || loopCount) {
        // Where it runs is found on the garment as worn; in pieces layout, both the belt and its loops lay out flat as ordinary fabric pieces.
        const b = beltSpec ?? {};
        const along = b.at === undefined && settings.top !== 'neck' ? 'top' : null;
        const at = b.at === undefined ? (along ? undefined : L.waistZ) : resolveGarmentHeight(b.at, form.bodyForm!);
        const wornX = shell.points.map(toWorld);
        const wornNormal = (i: number) => shellNormals[i];
        const lines = along ? chainLineRuns([...shell.edges, ...shell.seams, ...(shell.marks ?? [])], along) : [];
        const paths = beltPaths({ ...b, at: at === undefined ? undefined : toWorld([0, 0, at])[2] }, b.width ?? 0.032, lines, shell.tris, (i) => shell.part?.[i] ?? 'skin', wornX, wornNormal);
        const beltBelow = wornDraft ? wornDraft.wornAddOns : addOns;
        for (const rawP of beltPieces(b, loopCount, paths, shell.tris, wornPanels, hostPanels, x0, wornX, wornNormal, spacing, colour, !!beltSpec, beltBelow)) {
          const p = rawP.source === 'beltLoops' && settings.beltLoops === undefined ? { ...rawP, source: 'belt' } : rawP;
          pushSurfaceAddOn(p);
        }
      }
    }
    // Lapels turned back off the fronts' roll lines (on the front however it
    // lies: worn, or laid out flat as a piece), and a collar round the neckline.
    let wornLapelsForStand: AddOnPiece[] = [];
    if (settings.collar || (settings.lapels && settings.opening)) {
      // Modelled where the garment was cut (the shell lifted by its hang) and
      // let down with it after: on the hung neckline, lower on the back, a
      // collar wrapped the neck's flare into the shoulders and lay flat badly.
      const hang = shell.hang ?? [];
      const nShell = asPieces ? 0 : shell.points.length;
      const o0 = toWorld([0, 0, 0]), o1 = toWorld([0, 0, 1]), upW = [o1[0] - o0[0], o1[1] - o0[1], o1[2] - o0[2]];
      const liftW = (q: number[], h: number) => [q[0] + upW[0] * h, q[1] + upW[1] * h, q[2] + upW[2] * h];
      const xUp = x0.map((q, i) => (i < nShell ? liftW(q, hang[i] ?? 0) : q));
      const shellUp = shell.points.map((p, i) => [p[0], p[1], p[2] + (hang[i] ?? 0)]);
      const collarStartX = wornDraft ? shell.points.map(toWorld) : x0;
      const collarXUp = wornDraft ? shellUp.map(toWorld) : xUp;
      const hangAt = (q: number[], useWorn: boolean): number => {
        if (!useWorn && !nShell) return 0;
        const { tack } = nearestTack(q, shell.tris, collarXUp, (i) => shellNormals[i], 0, false, 0);
        return tack.tri.reduce((acc, i, k) => acc + tack.bary[k] * (hang[i] ?? 0), 0);
      };
      const makeLetDown = (useWorn: boolean) => (pieces: AddOnPiece[]) => {
        for (const piece of pieces) {
          const withLoc = piece as AddOnPiece & { loc?: (i: number, j: number) => number };
          const rowsPerCol = withLoc.loc ? withLoc.loc(1, 0) - withLoc.loc(0, 0) : 0;
          if (rowsPerCol > 1 && piece.start.length % rowsPerCol === 0) {
            const mCols = piece.start.length / rowsPerCol;
            const out: number[][] = new Array(piece.start.length);
            for (let c = 0; c < mCols; c++) {
              const h0 = hangAt(piece.start[c * rowsPerCol], useWorn);
              for (let r = 0; r < rowsPerCol; r++) out[c * rowsPerCol + r] = liftW(piece.start[c * rowsPerCol + r], -h0);
            }
            piece.start = out;
            continue;
          }
          piece.start = piece.start.map((q) => liftW(q, -hangAt(q, useWorn)));
        }
      };
      const letDown = makeLetDown(false);
      const rollRuns = chainLineRuns(shell.edges, 'roll').map((r) => r.run);
      const lapels = settings.lapels && settings.opening ? lapelPieces(settings.lapels, rollRuns, hostPanels, wornPanels, xUp, spacing) : [];
      for (const l of lapels) { l.piece.rgba = colour; l.piece.tint = 1; l.piece.source = 'lapels'; addOns.push(l.piece); }
      const collarLapels = wornDraft && settings.lapels && settings.opening
        ? lapelPieces(settings.lapels, rollRuns, wornPanels, wornPanels, collarXUp, spacing)
        : lapels;
      if (wornDraft && collarLapels.length) {
        makeLetDown(true)(collarLapels.map((l) => l.piece));
        wornLapelsForStand = collarLapels.map((l) => l.piece);
        wornDraft.wornAddOns.push(...wornLapelsForStand);
      }
      // A shawl's lapels run on round the neck as the collar, cut in one with the fronts.
      const shawl = lapels.length > 0 && !!settings.lapels?.shawl;
      if (settings.collar || shawl) {
        const ctx = {
          points: shellUp, tris: shell.tris, normals: vertexNormals(shellUp, shell.tris, new THREE.Matrix4()), form: form.bodyForm!,
          toWorld, fromWorld,
          x: collarXUp, worldNormal: (i: number) => shellNormals[i], spacing, lapels: collarLapels, colour, room: restOff(standLayer),
          letDown: makeLetDown(!!wornDraft), startX: collarStartX,
          panelPoints: (nm: string) => new Set(wornPanels.find((pn) => pn.name === nm)?.particles ?? []),
          panelUv: (nm: string, g: number) => { const pn = wornPanels.find((q) => q.name === nm), l = pn ? pn.particles.indexOf(g) : -1; return l >= 0 ? pn!.uv[l] : undefined; },
        };
        const necks = chainLineRuns(shell.edges, 'neckline');
        necks.forEach(({ run, closed }, k) => {
          // Let down as it is put right, last (ctx.letDown).
          const made = collarPieces(settings.collar ?? {}, run, closed, ctx, necks.length > 1 ? `${k + 1}` : '', shawl);
          // A shawl's collar is its lapels run on round the neck: it comes off with them.
          for (const p of made) {
            p.source = shawl ? 'lapels' : 'collar';
            p.sewnLine = 'neckline';
            if (wornDraft) {
              wornDraft.wornAddOns.push({ ...p, start: p.start.map((q) => q.slice()), tacks: p.tacks.map((t) => ({ ...t })) });
              addOns.push(wornDraft.convertToFlatPiece(p));
            } else {
              addOns.push(p);
            }
          }
        });
      }
      letDown(lapels.map((l) => l.piece));
    }
    // Button stands: the lapping front run on over the other along a buttoned
    // opening. Made once the lapels are: where a lapel turns back from the
    // break, or where a V neckline turns sharply up from the centre, the
    // stand's top ends there instead of climbing to the neck point.
    {
      const neckPts = new Set(shell.edges.filter((e) => e.name === 'neckline').flatMap((e) => e.path));
      const frontV = necklineCentreSlope(spec.garment, form.bodyForm!, standLayer, 'front') > 0.5;
      const backV = necklineCentreSlope(spec.garment, form.bodyForm!, standLayer, 'back') > 0.5;
      const standPanels = wornDraft ? wornDraft.wHostPanels : hostPanels;
      const standX = wornDraft ? wornDraft.wX : x0;
      for (const trim of settings.trims ?? []) {
        if (trim.kind !== 'button' || !trim.along || standWidth(trim) <= 0) continue;
        const buttons = new Set(trimList.filter((t) => t.trim === trim).map((t) => t.point));
        for (const { run } of chainLineRuns(shell.seams.filter((sm) => sm.open), trim.along)) {
          const holders = standPanels.map((_, k) => k).filter((k) => wornPanels[k].particles.includes(run[Math.floor(run.length / 2)]));
          const overK = holders.find((k) => panelSide[k] === (trim.lap ?? 'right')), underK = holders.find((k) => panelSide[k] !== (trim.lap ?? 'right'));
          if (overK === undefined || underK === undefined) continue;
          const stopAtEnd = [0, 1].map((end) => {
            const g = run[end ? run.length - 1 : 0];
            if (!neckPts.has(g)) return false;
            const cy = bodyFormSection(form.bodyForm!, shell.points[g][2]).centreY;
            return shell.points[g][1] < cy ? frontV : backV;
          }) as [boolean, boolean];
          const joinedUnder = (wornDraft ? wornLapelsForStand : addOns).filter((pc) => pc.joinPanel === standPanels[underK].name);
          const allUnderTris = standPanels.flatMap((hp, k) => (k === overK ? [] : hp.tris.map((l) => hp.particles[l])));
          const standShellOf = new Map<number, number>();
          for (const [g, at] of (wornDraft ? wornDraft.wWedgeParticle : wedgeParticle)) for (const p of at.values()) standShellOf.set(p, g);
          const standNormalOf = (i: number) => shellNormals[standShellOf.get(i) ?? i];
          const standOff = Math.max(LAP_OFF, stackLayerOffset(material.thickness));
          const stand = standPiece(`stand_${standPanels[overK].name}`, run, standPanels[overK], standPanels[underK], wornPanels[overK].particles, wornPanels[underK].particles, standWidth(trim), buttons, { ...trim, size: trim.size ?? TRIM_DEFAULTS.button.size, rgba: trim.rgba ?? TRIM_DEFAULTS.button.rgba }, doneUp(trim), standX,
            (across) => warnings.push(`trims[${(settings.trims ?? []).indexOf(trim)}].stand ${standWidth(trim)} m laps past the edge of the front under it, which is about ${across.toFixed(2)} m across from the opening at its narrowest; a stand laps over that front only.`),
            joinedUnder,
            stopAtEnd,
            standOff,
            allUnderTris,
            standNormalOf);
          if (stand) {
            stand.rgba = colour;
            stand.tint = 1;
            stand.source = `trims.${(settings.trims ?? []).indexOf(trim)}.stand=0`;
            if (wornDraft) {
              wornDraft.wornAddOns.push({ ...stand, start: stand.start.map((q) => q.slice()), tacks: stand.tacks.map((t) => ({ ...t })) });
              addOns.push(wornDraft.convertToFlatPiece(stand));
            } else {
              addOns.push(stand);
              // Lift already-built collar fall vertices that overlap the button stand so they
              // sit a full layer outside `standOff` instead of interleaving at the same offset.
              const target = standOff + LAP_OFF;
              const near2 = (1.5 * spacing) ** 2;
              for (const pc of addOns) {
                if (pc.source !== 'collar') continue;
                for (const tk of pc.tacks) {
                  if (tk.offset >= target) continue;
                  const w = pc.start[tk.local];
                  if (!stand.start.some((q) => (q[0] - w[0]) ** 2 + (q[1] - w[1]) ** 2 + (q[2] - w[2]) ** 2 < near2)) continue;
                  const [a, b, c] = tk.tri;
                  const dx = w[0] - (tk.bary[0] * x0[a][0] + tk.bary[1] * x0[b][0] + tk.bary[2] * x0[c][0]);
                  const dy = w[1] - (tk.bary[0] * x0[a][1] + tk.bary[1] * x0[b][1] + tk.bary[2] * x0[c][1]);
                  const dz = w[2] - (tk.bary[0] * x0[a][2] + tk.bary[1] * x0[b][2] + tk.bary[2] * x0[c][2]);
                  const dl = Math.hypot(dx, dy, dz);
                  if (dl > 1e-9) {
                    const extra = target - tk.offset;
                    w[0] += (dx / dl) * extra;
                    w[1] += (dy / dl) * extra;
                    w[2] += (dz / dl) * extra;
                    tk.offset = target;
                  }
                }
              }
            }
          }
        }
      }
    }
    // Linings and facings held where the shell is, once a stand has moved the over front's edge.
    reseatHeld();
    // Cloth of any shape sewn on along its lines, plus straps and cords.
    let finalAttachedList: GarmentAttachment[] | undefined = settings.attached;
    const onPieceCurves = draftLines(settings.curves, form.bodyForm).filter((c) => c.on);
    if (settings.attached?.length || settings.straps?.length || settings.cords?.length) {
      // The form as well as the garment to start clear of: hung past the garment's edge, a piece starts by the body.
      const formPts: number[][] = [], formTris: number[] = [];
      for (const g of bodyFormGeoms(form.bodyForm!, 'form')) {
        if (g.type !== 'mesh' || !g.vertices || !g.faces) continue;
        const base = formPts.length;
        for (let i = 0; i < g.vertices.length; i += 3) formPts.push(toWorld([g.vertices[i], -g.vertices[i + 2], g.vertices[i + 1]]));
        for (const f of g.faces) formTris.push(base + f);
      }
      const formNormals = vertexNormals(formPts, formTris, new THREE.Matrix4());
      const formSurf = { pts: formPts, tris: formTris, normalOf: (i: number) => formNormals[i] };
      // The garment by its particles, each lip of an opening its own cloth: a
      // shell triangle at a point of an open line takes that point's particle
      // on its side (by the shell's points alone, a piece sewn along an
      // opening was tacked to triangles across both lips).
      const activeWedgeParticle = wornDraft ? wornDraft.wWedgeParticle : wedgeParticle;
      const workX = wornDraft ? wornDraft.wX : x0;
      const priorWorn = wornDraft ? wornDraft.wornAddOns : addOns;
      const shellOf = new Map<number, number>();
      for (const [g, at] of activeWedgeParticle) for (const p of at.values()) shellOf.set(p, g);
      const hostTris = wornDraft
        ? wornDraft.wTris
        : shell.tris.map((g, c) => { const w = wedges.wedgeOfTri.get(g)?.get(Math.floor(c / 3)); return w === undefined ? g : wedgeParticle.get(g)?.get(w) ?? g; });
      const hostNormalOf = (i: number) => shellNormals[shellOf.get(i) ?? i];
      const lipsAt = (g: number) => { const at = activeWedgeParticle.get(g); return at && at.size > 1 ? [...new Set(at.values())] : []; };
      const runsOf = (along: string) => chainLineRuns([...shell.edges, ...shell.seams, ...(shell.marks ?? [])], along);

      if (settings.attached?.length) {
        // The form's limbs, for a piece worn over the one its line goes round (only looked at for one that is).
        const fitLimbs = (): FitLimbs | undefined => {
          if (!settings.attached!.some((a) => a.fit)) return undefined;
          const limbs = formLimbs(form.bodyForm!);
          return {
            paths: LIMB_NAMES.map((nm) => ({ name: nm, path: limbs[nm].path, length: limbs[nm].length })), toWorld,
            fromWorld,
          };
        };
        const turns = new Map((spec.arrange ?? []).flatMap((a) => ('turn' in a ? [[a.piece, a.turn] as [string, number]] : [])));
        const attachWarnings: string[] = [];
        // Sculpting reaches a piece placed as worn too: its free cloth stood off the body as the garment's is.
        const field = sculptField(settings.sculpt, form.bodyForm);
        let attachedList = settings.attached.map((a) => {
          if (!a.worn) return a;
          const resolved = resolveWornPoints(a.worn, form.bodyForm);
          return { ...a, worn: field.most ? sculptWorn(resolved, field.at) : resolved };
        });
        // And lines drawn on one (GarmentCurve.on) cut, seam or open it, as they do the garment's cloth.
        const sliceCurves = onPieceCurves.filter((c) => c.kind === 'cut' || c.kind === 'seam' || c.kind === 'open');
        if (sliceCurves.length) {
          const firstPass = linesOnAttached(attachedList, sliceCurves, form.bodyForm);
          attachedList = firstPass.list;
          const remaining = sliceCurves.filter((c) => !firstPass.done.includes(c.name));
          if (remaining.length && attachedList.some((a) => !a.worn && remaining.some((c) => c.on === a.name || c.on!.startsWith(`${a.name}_`)))) {
            const probe = attachedPieces(attachedList, runsOf, workX, hostTris, hostNormalOf, spacing, colour, priorWorn,
              [{ x: formPts, tris: formTris, normalOf: (i) => formNormals[i] }], turns, materialName, [], toWorld, fabrics, fitLimbs(), lipsAt, form.bodyForm);
            attachedList = attachedList.flatMap((a, idx) => {
              if (a.worn || !remaining.some((c) => c.on === a.name || c.on!.startsWith(`${a.name}_`))) return [a];
              const matches = probe.filter((pc) => pc.source === `attached.${idx}`);
              if (!matches.length) return [a];
              return matches.map((pc) => {
                const ws = wornSamples(pc.uv, pc.start, pc.outline, fromWorld, 1500, pc.tris);
                return {
                  ...a,
                  name: pc.name,
                  ...(matches.length > 1 ? { repeat: undefined } : {}),
                  worn: field.most ? sculptWorn(ws.samples, field.at) : ws.samples,
                  ...(ws.tris ? { wornTris: ws.tris } : {}),
                };
              });
            });
            attachedList = linesOnAttached(attachedList, remaining, form.bodyForm).list;
          }
        }
        finalAttachedList = attachedList;
        const madeAttached = attachedPieces(attachedList, runsOf, workX, hostTris, hostNormalOf, spacing, colour, priorWorn,
          [{ x: formPts, tris: formTris, normalOf: (i) => formNormals[i] }], turns, materialName, attachWarnings, toWorld, fabrics, fitLimbs(), lipsAt, form.bodyForm);
        for (const p of madeAttached) {
          if (wornDraft) {
            wornDraft.wornAddOns.push({ ...p, start: p.start.map((q) => q.slice()), tacks: p.tacks.map((t) => ({ ...t })) });
            addOns.push(wornDraft.convertToFlatPiece(p));
          } else {
            addOns.push(p);
          }
        }
        if (attachWarnings.length) warnings.push(...attachWarnings);
      }

      if (settings.straps?.length) {
        const madeStraps = strapPieces(settings.straps, form.bodyForm!, toWorld, fromWorld, workX, hostTris, hostNormalOf, formSurf, spacing, colour, priorWorn);
        for (const p of madeStraps) {
          if (wornDraft) {
            wornDraft.wornAddOns.push({ ...p, start: p.start.map((q) => q.slice()), tacks: p.tacks.map((t) => ({ ...t })) });
            addOns.push(wornDraft.convertToFlatPiece(p));
          } else {
            addOns.push(p);
          }
        }
      }

      if (settings.cords?.length) {
        const posOf = (p: number): [number, number, number] => [workX[p][0], workX[p][1], workX[p][2]];
        const cordRes = cordPieces(
          settings.cords,
          form.bodyForm!,
          runsOf,
          (run, closed, span) => sampleLineRun(run, closed, posOf, span),
          lipsAt,
          toWorld,
          workX,
          hostTris,
          hostNormalOf,
          formSurf,
          priorWorn,
          warnings,
        );
        for (const p of cordRes.pieces) {
          if (wornDraft) {
            wornDraft.wornAddOns.push({ ...p, start: p.start.map((q) => q.slice()), tacks: p.tacks.map((t) => ({ ...t })) });
            addOns.push(wornDraft.convertToFlatPiece(p));
          } else {
            addOns.push(p);
          }
        }
        for (const er of cordRes.elasticRuns) {
          if (wornDraft) {
            addShellElasticRun(er.run.map((wp) => wornDraft.wShellOf.get(wp) ?? wp), er.closed, er);
          } else {
            addElasticRun(er.run, er.closed, er);
          }
        }
        for (const pe of cordRes.pairElastics) {
          const pa = wornDraft ? wornDraft.laidParticleOf(pe.a) : pe.a;
          const pb = wornDraft ? wornDraft.laidParticleOf(pe.b) : pe.b;
          if (pa !== undefined && pb !== undefined && pa !== pb) {
            elastics.push(pa, pb);
            elasticRest.push(pe.rest);
            elasticFlat.push(pe.flat);
            elasticAlpha.push(pe.alpha);
          }
        }
      }
    }
    // Pieces let into slits the shell opened (garmentInserts): worn, their sides the slits' lips' own particles; laid out as pieces, flat beside their slit and stitched to the lips' panel copies over sewTime.
    if (shell.inserts?.length) {
      const lipParticles = asPieces ? (() => {
        const edgeKey = (a: number, b: number) => (a < b ? `${a},${b}` : `${b},${a}`);
        const edgeOwner = new Map<string, [number, number][]>();
        hostPanels.forEach((hp, k) => {
          const wp = wornPanels[k];
          for (let t = 0; t < wp.tris.length; t += 3) {
            const c = [wp.tris[t], wp.tris[t + 1], wp.tris[t + 2]];
            for (let e = 0; e < 3; e++) {
              const la = c[e], lb = c[(e + 1) % 3], ga = wp.particles[la], gb = wp.particles[lb];
              if (ga < 0 || gb < 0) continue;
              const kk = edgeKey(ga, gb);
              const list = edgeOwner.get(kk) ?? edgeOwner.set(kk, []).get(kk)!;
              list.push([ga, hp.particles[la]], [gb, hp.particles[lb]]);
            }
          }
        });
        return (lip: number[]) => {
          const out = new Map<number, number[]>();
          const add = (g: number, p: number) => {
            const list = out.get(g) ?? out.set(g, []).get(g)!;
            if (!list.includes(p)) list.push(p);
          };
          for (let k = 1; k < lip.length; k++) {
            const entries = edgeOwner.get(edgeKey(lip[k - 1], lip[k]));
            if (entries) for (const [g, p] of entries) add(g, p);
          }
          for (const g of lip) if (!out.has(g)) for (const p of copies.get(g) ?? []) add(g, p);
          return out;
        };
      })() : undefined;
      const insertX = asPieces ? shell.points.map(toWorld) : x0;
      addOns.push(...insertPieces(
        shell.inserts,
        (along) => chainLineRuns(shell.edges, along),
        (along) => new Set([...shell.seams, ...shell.edges, ...(shell.marks ?? [])].filter((l) => linePicks(l.name, along)).flatMap((l) => l.path)),
        insertX, asPieces ? [] : tris, (i) => shellNormals[i], spacing, colour, toWorld, warnings,
        lipParticles ? { standOff: PIECE_STAND_OFF, lipParticles, hostX: x0, hostTris: tris } : undefined,
      ));
    }
    overlayTrisStart = tris.length;
    // Which way each particle's cloth faces out, from the triangles placed so
    // far (the garment's, then each add-on's as it is placed): what a piece's
    // triangles with no tack of their own face as, from the nearest point of
    // it that is held to or shared with cloth already placed.
    const facesOut: number[][] = x0.map(() => [0, 0, 0]);
    const addFacing = (tri: number[]) => {
      const f = triNormal(x0, tri);
      for (const p of tri) { while (facesOut.length <= p) facesOut.push([0, 0, 0]); for (let c = 0; c < 3; c++) facesOut[p][c] += f[c]; }
    };
    for (let t = 0; t < tris.length; t += 3) addFacing([tris[t], tris[t + 1], tris[t + 2]]);
    const placed = new Map<string, (local: number) => number>();
    let anyShared = false;
    // Each add-on as placed, for what its edges are sewn to (sewnOnEdges, once all are placed).
    const panelGroups = groups.length;
    const addOnElastics: { run: number[]; cfg: { ratio?: number; stiffness?: number } }[] = [];
    const placedOn: { piece: AddOnPiece; particleOf: (local: number) => number; group: number | null; onPiece: Map<number, string> }[] = [];
    for (const piece of addOns) {
      // Its own points are new particles; its shared ones are particles already (the garment's, or an earlier add-on's).
      const base = x0.length;
      const sharedAt = new Map((piece.shared ?? []).map((sh) => [sh.local, sh.particle ?? placed.get(sh.piece!)!(sh.at!)]));
      const own = new Map<number, number>();
      piece.uv.forEach((_, i) => { if (!sharedAt.has(i)) own.set(i, base + own.size); });
      const particleOf = (local: number) => sharedAt.get(local) ?? own.get(local)!;
      for (const el of piece.elasticRuns ?? []) addOnElastics.push({ run: el.locals.map(particleOf), cfg: el });
      placed.set(piece.name, particleOf);
      if (sharedAt.size) anyShared = true;
      // Tacked onto an earlier add-on (a belt over a pocket): its points, as particles now.
      const onPiece = new Map(piece.tacks.filter((tk) => tk.onPiece && !tk.lift).map((tk) => [tk.local, tk.onPiece!]));
      piece.tacks = piece.tacks.map((tk) => { const on = tk.onPiece ? placed.get(tk.onPiece) : undefined; return on ? { ...tk, tri: [on(tk.tri[0]), on(tk.tri[1]), on(tk.tri[2])], onPiece: undefined } : tk; });
      // Its own fabric (pieceFabrics) over the one it was made in.
      const fab = fabricOf(piece.name);
      if (fab.material) piece.material = fab.material;
      if (fab.materialOverrides) piece.materialOverrides = { ...piece.materialOverrides, ...fab.materialOverrides };
      if (fab.rgba) { piece.rgba = fab.rgba; delete piece.tint; }
      const pieceFused = interfacingOf(interfacing, piece.name);
      const pieceOwn = resolveClothMaterial(fabricMaterial(piece.material ?? materialName, fabrics), piece.materialOverrides);
      const pm0 = pieceFused ? fused(pieceOwn, pieceFused) : pieceOwn;
      const isLinedAttached = compositeLining && !!piece.source?.startsWith('attached.') && !piece.noPattern && clothBendRigidity(pieceOwn) < BOARD_STIFFNESS;
      const lMat = isLinedAttached ? liningMatFor(piece.name) : null;
      const pm = lMat ? lined(pm0, lMat) : pm0;
      if (pm.damping !== material.damping) {
        piece.uv.forEach((_, i) => dampByParticle.set(particleOf(i), pm.damping));
      }
      const grainDeg = settings.pieceGrains && Object.hasOwn(settings.pieceGrains, piece.name) ? settings.pieceGrains[piece.name] : (piece.grain ?? grainOf(piece.name));
      const stretch = (pm.young * pm.thickness) / (material.young * material.thickness), bend = clothBendRigidity(pm) / Math.max(1e-12, clothBendRigidity(material));
      // Fusible interfacing stiffens cloth without turning a curved piece (e.g. a padded stand collar) into a rigid flat board.
      if (clothBendRigidity(pieceOwn) >= BOARD_STIFFNESS) boards.push({ particles: piece.uv.map((_, i) => particleOf(i)), rest: piece.rest3 ?? piece.uv.map(([u, vv]) => [u * (piece.shrink ?? 1), vv]), tris: piece.tris, held: [...piece.tacks.map((tk) => tk.local), ...(piece.shared ?? []).map((sh) => sh.local)] });
      // Cut short of where it starts, if drawn in: its flat length is its rest.
      const uv = piece.uv.map(([u, vv]) => [u * (piece.shrink ?? 1), vv]);
      piece.start.forEach((q, i) => { if (own.has(i)) { x0.push(q); mass.push(0); } });
      const tackOf = new Map(piece.tacks.map((tk) => [tk.local, tk]));
      for (const st of piece.stitches ?? []) addStitch(particleOf(st.local), st.particle, st.sew ? sewTime : 0);
      for (const [i, j] of piece.selfStitches ?? []) addStitch(particleOf(i), particleOf(j), sewTime);
      if (piece.drop) piece.uv.forEach((_, i) => drop.push(particleOf(i)));
      // Where its cloth's outside is known: its tacks (the triangle each is
      // held over) and its points that are cloth already placed (a collar's
      // neck edge on the neckline, a fall's on its stand).
      const facing: { at: number[]; n: number[] }[] = piece.tacks.map((tk) => ({ at: x0[particleOf(tk.local)], n: triNormal(x0, tk.tri) }));
      for (const [, p] of sharedAt) { const f = facesOut[p], fl = f ? Math.hypot(f[0], f[1], f[2]) : 0; if (fl > 1e-9) facing.push({ at: x0[p], n: [f[0] / fl, f[1] / fl, f[2] / fl] }); }
      // Its triangles as wound for the solver, in its own points, to draw it
      // by: drawn as meshed, a button stand's faced the body, and its buttons,
      // set out along its normals, were drawn on its inside.
      // Oriented coherently across each manifold piece so grazing ~90 deg angles
      // (a horizontal cap visor sewn to a vertical crown band, or collar tips at
      // a gorge) never flip individual interior triangles into duplicate half-edges.
      const nTris = piece.tris.length / 3;
      const triDot = new Float64Array(nTris);
      let pieceAlign = 0;
      for (let t = 0; t < piece.tris.length; t += 3) {
        const [i, j, l] = [piece.tris[t], piece.tris[t + 1], piece.tris[t + 2]];
        const [pi, pj, pl] = [particleOf(i), particleOf(j), particleOf(l)];
        let n: number[];
        if (piece.facing) {
          const fi = piece.facing[i], fj = piece.facing[j], fl = piece.facing[l];
          const sx = fi[0] + fj[0] + fl[0], sy = fi[1] + fj[1] + fl[1], sz = fi[2] + fj[2] + fl[2];
          const sl = Math.hypot(sx, sy, sz) || 1;
          n = [sx / sl, sy / sl, sz / sl];
        } else {
          const tk = tackOf.get(i) ?? tackOf.get(j) ?? tackOf.get(l);
          n = tk ? triNormal(x0, tk.tri) : [0, 0, 0];
          if (!tk && facing.length) {
            const c = [0, 1, 2].map((k) => (x0[pi][k] + x0[pj][k] + x0[pl][k]) / 3);
            let bd = Infinity;
            for (const f of facing) { const d = (f.at[0] - c[0]) ** 2 + (f.at[1] - c[1]) ** 2 + (f.at[2] - c[2]) ** 2; if (d < bd) { bd = d; n = f.n; } }
          }
        }
        const ux = x0[pj][0] - x0[pi][0], uy = x0[pj][1] - x0[pi][1], uz = x0[pj][2] - x0[pi][2];
        const vx = x0[pl][0] - x0[pi][0], vy = x0[pl][1] - x0[pi][1], vz = x0[pl][2] - x0[pi][2];
        const fx = uy * vz - uz * vy, fy = uz * vx - ux * vz, fz = ux * vy - uy * vz;
        const fl = Math.hypot(fx, fy, fz);
        const wDot = fx * n[0] + fy * n[1] + fz * n[2];
        pieceAlign += wDot;
        triDot[t / 3] = fl > 1e-12 ? wDot / fl : 0;
      }
      const flipPiece = pieceAlign < 0;
      const host = piece.joinPanel ? groups.find((gr) => gr.name === `${name}__${piece.joinPanel}`) : undefined;
      let flipRender = flipPiece;
      if (host) {
        const hostHalf = new Set<string>();
        for (let t = 0; t < host.tris.length; t += 3) {
          const hp = [host.particles[host.tris[t]], host.particles[host.tris[t + 1]], host.particles[host.tris[t + 2]]];
          for (let e = 0; e < 3; e++) hostHalf.add(`${hp[e]}->${hp[(e + 1) % 3]}`);
        }
        let sameDir = 0, oppDir = 0;
        for (let t = 0; t < piece.tris.length; t += 3) {
          const pp = [particleOf(piece.tris[t]), particleOf(piece.tris[t + 1]), particleOf(piece.tris[t + 2])];
          for (let e = 0; e < 3; e++) {
            const a = pp[e], b = pp[(e + 1) % 3];
            if (hostHalf.has(`${a}->${b}`)) sameDir++;
            if (hostHalf.has(`${b}->${a}`)) oppDir++;
          }
        }
        if (sameDir + oppDir > 0) flipRender = sameDir > oppDir;
      }
      const wound: number[] = [];
      for (let t = 0; t < piece.tris.length; t += 3) {
        const [i, j, l] = [piece.tris[t], piece.tris[t + 1], piece.tris[t + 2]];
        const [pi, pj, pl] = [particleOf(i), particleOf(j), particleOf(l)];
        const flipSolver = piece.facing ? flipPiece : triDot[t / 3] < 0;
        if (flipSolver) tris.push(pi, pl, pj); else tris.push(pi, pj, pl);
        if (flipRender) wound.push(i, l, j); else wound.push(i, j, l);
        addFacing(tris.slice(-3));
        for (const [a, c] of [[i, j], [j, l], [l, i]]) {
          const du = uv[a][0] - uv[c][0], dv = uv[a][1] - uv[c][1];
          edges.add(particleOf(a), particleOf(c), Math.hypot(du, dv), stretch * anisotropicEdgeScale(pm, du, dv, grainDeg));
        }
        const m = (pm.arealDensity * flatArea(uv[i], uv[j], uv[l])) / 3;
        mass[pi] += m; mass[pj] += m; mass[pl] += m;
      }
      const pressedRest = (piece as AddOnPiece & { pressedRest?: number[][] }).pressedRest;
      if (material.bending) addBends(piece.tris, uv, particleOf, bends, bend, pressedRest ?? (piece.pressed ? piece.start.map((q, i) => (sharedAt.has(i) ? x0[particleOf(i)] : q)) : piece.rest3));
      // Across the seam where it is tacked on: bending from its first row of
      // triangles into the cloth under it, at its own stiffness, resting at
      // the angle it starts at, for a piece whose shape is set (pressed, cut
      // to a curve, or a board). Tacked points alone hinge freely, and a stiff
      // piece (a cap's peak) folded down at its seam however stiff it was.
      // Soft cloth sewn on hinges at its seam as a seam does: held to the
      // angle it started at, a hood pulled down off the head climbed back up
      // over it once let go.
      const setShape = piece.pressed || !!piece.rest3 || clothBendRigidity(pieceOwn) >= BOARD_STIFFNESS;
      if (!asPieces && material.bending && piece.tacks.length && setShape) {
        for (let t = 0; t < piece.tris.length; t += 3) for (let e = 0; e < 3; e++) {
          const a = piece.tris[t + e], b = piece.tris[t + ((e + 1) % 3)], o = piece.tris[t + ((e + 2) % 3)];
          const ta = tackOf.get(a), tb = tackOf.get(b);
          if (!ta || !tb || ta.lift || tb.lift || tackOf.has(o)) continue;
          // The host's point under the seam furthest from it, on the far side from the piece.
          const pa = piece.start[a], pb = piece.start[b], ab = [pb[0] - pa[0], pb[1] - pa[1], pb[2] - pa[2]], l2 = ab[0] ** 2 + ab[1] ** 2 + ab[2] ** 2;
          if (l2 < 1e-12) continue;
          const offLine = (q: number[]) => { const r = [q[0] - pa[0], q[1] - pa[1], q[2] - pa[2]], k = (r[0] * ab[0] + r[1] * ab[1] + r[2] * ab[2]) / l2; return Math.hypot(r[0] - k * ab[0], r[1] - k * ab[1], r[2] - k * ab[2]); };
          const host = [...ta.tri, ...tb.tri].reduce((best, h) => (offLine(x0[h]) > offLine(x0[best]) ? h : best), ta.tri[0]);
          if (offLine(x0[host]) < 1e-4) continue;
          addStencil([particleOf(a), particleOf(b), particleOf(o), host], [pa, pb, piece.start[o], x0[host]], bends, bend);
        }
      }
      addLimits(piece.tris, uv, particleOf, limits, pm, grainDeg);
      for (const tk of piece.tacks) tacks.push({ particle: particleOf(tk.local), tri: tk.tri, bary: tk.bary, offset: tk.offset, lift: tk.lift });
      // Drawn in, it gathers the cloth under it, which bunches rather than squeezes (as under an elastic).
      if (piece.shrink && piece.shrink < 1) for (const tk of piece.tacks) for (let e = 0; e < 3; e++) edges.setMinRatio(tk.tri[e], tk.tri[(e + 1) % 3], piece.shrink);
      const trims: ClothTrim[] = (piece.trims ?? []).map(({ trim, local }) => ({ kind: trim.kind, particle: local, size: trim.size ?? TRIM_DEFAULTS[trim.kind].size, ...(trim.height !== undefined ? { height: trim.height } : {}), rgba: trim.rgba ?? TRIM_DEFAULTS[trim.kind].rgba }));
      if (host && joinGroup(host, { ...piece, tris: wound }, particleOf)) { placedOn.push({ piece, particleOf, group: null, onPiece }); continue; }
      placedOn.push({ piece, particleOf, group: groups.length, onPiece });
      groups.push({
        name: `${name}__${piece.name}`, rgba: piece.rgba, ...(piece.tint !== undefined ? { tint: piece.tint } : {}), material: piece.material ?? materialName, ...(pieceFused ? { interfacing: pieceFused } : {}),
        particles: piece.uv.map((_, i) => particleOf(i)), tris: wound,
        ...(piece.noPattern ? {} : { flat: { uv: uv.map(([u, vv]) => [u, vv]), outline: piece.outline.slice(), ...(piece.holes?.length ? { holes: piece.holes.map((h) => h.slice()) } : {}), strain95: piece.strain95 ?? 0, marks: trims, ...(piece.source ? { source: piece.source } : {}), ...(piece.mirror ? { mirror: piece.mirror } : {}), ...(grainDeg ? { grain: grainDeg } : {}) } }),
        ...(trims.length ? { trims } : {}),
        ...(piece.pattern ? { pattern: piece.pattern } : {}),
      });
    }
    // Elastic in a piece sewn on, once its cloth is all there.
    for (const { run, cfg } of addOnElastics) addElasticRun(run, false, cfg);
    sewnOnEdges(groups, panelGroups, placedOn, name);
    if (finalAttachedList?.length) pairMirrored(groups, finalAttachedList, name);
    // Support `kind: 'line'` curves drawn on `attached` pieces so named-line ties/elastics can reference them.
    const attachedMarkLines: { name: string; path: number[] }[] = [];
    for (const c of onPieceCurves) {
      if (c.kind !== 'line') continue;
      for (const r of placedOn) {
        if (!(c.on === r.piece.name || c.on!.startsWith(`${r.piece.name}_`))) continue;
        const refPts = wornDraft
          ? (wornDraft.wornAddOns.find((w) => w.name === r.piece.name)?.start ?? r.piece.start).map(fromWorld)
          : r.piece.uv.map((_, l) => fromWorld(x0[r.particleOf(l)]));
        for (const [a, b] of traceLineOnMesh(c, r.piece.uv, refPts, r.piece.tris, form.bodyForm)) {
          const pa = r.particleOf(a), pb = r.particleOf(b);
          if (pa !== pb) attachedMarkLines.push({ name: c.name, path: [pa, pb] });
        }
      }
    }
    if (attachedMarkLines.length) {
      (garmentLines ??= []).push(...attachedMarkLines);
      for (const el of settings.elastics ?? []) {
        for (const { run, closed } of chainLineRuns(attachedMarkLines, el.along)) addElasticRun(run, closed, el);
      }
    }
    // Where an add-on runs on from the garment through shared points (a lapel
    // off its roll line, a collar off the neckline), the cloth bends there as
    // it starts: pressed.
    // Pieces sewn to each other, now all are placed.
    for (const piece of addOns) for (const j of piece.joinTo ?? []) {
      const a = placed.get(piece.name), b = placed.get(j.piece);
      if (a && b) {
        const pa = a(j.local), pb = b(j.at);
        const gap = Math.hypot(x0[pa][0] - x0[pb][0], x0[pa][1] - x0[pb][1], x0[pa][2] - x0[pb][2]);
        addStitch(pa, pb, gap > 0.025 ? sewTime : 0);
      }
    }
    // When lining is enabled on a garment with sewn-on (`attached`) pieces (hoods, capes, sleeves/tubes),
    // also draft a lining piece (`lining_<name>`) inside each non-board sewn-on piece.
    if (lining && placedOn.length) {
      const attachedHosts: AttachedLiningHost[] = [];
      for (const r of placedOn) {
        if (!r.piece.source?.startsWith('attached.') || r.group === null || r.piece.noPattern) continue;
        const hostGroup = groups[r.group];
        if (!hostGroup?.flat || !hostGroup.tris.length) continue;
        const pieceOwn = resolveClothMaterial(fabricMaterial(r.piece.material ?? materialName, fabrics), r.piece.materialOverrides);
        if (clothBendRigidity(pieceOwn) >= BOARD_STIFFNESS) continue;
        const sewnVerts = new Set<number>();
        for (const tk of r.piece.tacks) if (!tk.lift && !r.onPiece.has(tk.local)) sewnVerts.add(tk.local);
        for (const st of r.piece.stitches ?? []) sewnVerts.add(st.local);
        attachedHosts.push({
          name: r.piece.name,
          points: hostGroup.particles.map((p) => x0[p]),
          uv: hostGroup.flat.uv,
          tris: hostGroup.tris,
          outline: hostGroup.flat.outline,
          particles: hostGroup.particles,
          sewn: sewnVerts,
          selfStitches: r.piece.selfStitches ?? [],
          joins: r.piece.joinTo ?? [],
          thickness: pieceOwn.thickness,
          ...(hostGroup.flat.mirror ? { mirror: hostGroup.flat.mirror } : {}),
          ...(hostGroup.flat.grain !== undefined ? { grain: hostGroup.flat.grain } : {}),
          ...(r.piece.sewnLine ? { sewnLine: r.piece.sewnLine } : {}),
        });
      }
      if (compositeLining) {
        const attachedLinings = attachedLiningPieces(attachedHosts, { turnUp: lining.turnUp, jump: lining.jump, patternOnly: true });
        for (const lp of attachedLinings) {
          const fab = fabricOf(lp.name);
          const matName: FabricName = fab.material ?? lining.material;
          const grainDeg = settings.pieceGrains && Object.hasOwn(settings.pieceGrains, lp.name) ? settings.pieceGrains[lp.name] : (lp.grain ?? 0);
          groups.push({
            name: `${name}__${lp.name}`, role: 'lining',
            rgba: fab.rgba ?? lining.rgba,
            material: matName, particles: [], tris: [],
            flat: { uv: lp.uv.map(([u, v]) => [u, v]), outline: lp.outline.slice(), strain95: 0, edges: lp.edges.map((e) => ({ ...e })), ...(lp.mirror ? { mirror: lp.mirror } : {}), ...(grainDeg ? { grain: grainDeg } : {}) },
            ...(lining.pattern ? { pattern: lining.pattern } : {}),
            trims: [],
          });
        }
      } else {
        // Keep attached linings strictly between their host attached piece and the outer garment shell below it.
        // Exclude shell lining & facing groups so a point poking inside the outer shell is never misread as outside lining_back.
        const shellTrisForLining = groups.slice(0, panelGroups).filter((g) => !g.role).flatMap((g) => g.tris.map((l) => g.particles[l]));
        const cell = 0.03;
        const cellKey = (i: number, j: number, k: number) => `${i},${j},${k}`;
        const shellBuckets = new Map<string, number[]>();
        if (attachedHosts.length) {
          for (let t = 0; t < shellTrisForLining.length; t += 3) {
            const a = x0[shellTrisForLining[t]], b = x0[shellTrisForLining[t + 1]], c = x0[shellTrisForLining[t + 2]];
            const lo0 = Math.floor(Math.min(a[0], b[0], c[0]) / cell), hi0 = Math.floor(Math.max(a[0], b[0], c[0]) / cell);
            const lo1 = Math.floor(Math.min(a[1], b[1], c[1]) / cell), hi1 = Math.floor(Math.max(a[1], b[1], c[1]) / cell);
            const lo2 = Math.floor(Math.min(a[2], b[2], c[2]) / cell), hi2 = Math.floor(Math.max(a[2], b[2], c[2]) / cell);
            for (let i = lo0; i <= hi0; i++) for (let j = lo1; j <= hi1; j++) for (let k = lo2; k <= hi2; k++) {
              const kk = cellKey(i, j, k);
              (shellBuckets.get(kk) ?? shellBuckets.set(kk, []).get(kk)!).push(t);
            }
          }
        }
        const maxDepthAt = (at: number[], nrm: number[], want: number, minDep: number): number => {
          const ci = Math.floor(at[0] / cell), cj = Math.floor(at[1] / cell), ck = Math.floor(at[2] / cell);
          let bestGap = Infinity;
          for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) for (let dk = -1; dk <= 1; dk++) {
            for (const t of shellBuckets.get(cellKey(ci + di, cj + dj, ck + dk)) ?? []) {
              const a = x0[shellTrisForLining[t]], b = x0[shellTrisForLining[t + 1]], c = x0[shellTrisForLining[t + 2]];
              const ab = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], ac = [c[0] - a[0], c[1] - a[1], c[2] - a[2]], ap = [at[0] - a[0], at[1] - a[1], at[2] - a[2]];
              const d1 = ab[0] * ap[0] + ab[1] * ap[1] + ab[2] * ap[2], d2 = ac[0] * ap[0] + ac[1] * ap[1] + ac[2] * ap[2];
              const d3 = ab[0] * ab[0] + ab[1] * ab[1] + ab[2] * ab[2], d4 = ab[0] * ac[0] + ab[1] * ac[1] + ab[2] * ac[2], d5 = ac[0] * ac[0] + ac[1] * ac[1] + ac[2] * ac[2];
              const den = d3 * d5 - d4 * d4;
              let u = den > 1e-14 ? (d5 * d1 - d4 * d2) / den : 0, v = den > 1e-14 ? (d3 * d2 - d4 * d1) / den : 0;
              u = Math.max(0, Math.min(1, u)); v = Math.max(0, Math.min(1 - u, v));
              const px = a[0] + ab[0] * u + ac[0] * v, py = a[1] + ab[1] * u + ac[1] * v, pz = a[2] + ab[2] * u + ac[2] * v;
              const rx = at[0] - px, ry = at[1] - py, rz = at[2] - pz;
              const d = Math.hypot(rx, ry, rz);
              if (d > 0.025) continue;
              const along = rx * nrm[0] + ry * nrm[1] + rz * nrm[2];
              const lat = Math.hypot(rx - nrm[0] * along, ry - nrm[1] * along, rz - nrm[2] * along);
              if (along > 0 && lat < 0.005 && along < bestGap) bestGap = along;
            }
          }
          if (bestGap < want * 1.6) return Math.min(want, Math.max(Math.min(minDep, bestGap * 0.5), bestGap * 0.55));
          return want;
        };
        const keepClearOfShell = (q: number[]) => {
          const ci = Math.floor(q[0] / cell), cj = Math.floor(q[1] / cell), ck = Math.floor(q[2] / cell);
          let bestD = Infinity, bestP: number[] | null = null, bestN: number[] | null = null;
          for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) for (let dk = -1; dk <= 1; dk++) {
            for (const t of shellBuckets.get(cellKey(ci + di, cj + dj, ck + dk)) ?? []) {
              const i0 = shellTrisForLining[t], i1 = shellTrisForLining[t + 1], i2 = shellTrisForLining[t + 2];
              const a = x0[i0], b = x0[i1], c = x0[i2];
              const ab = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], ac = [c[0] - a[0], c[1] - a[1], c[2] - a[2]], ap = [q[0] - a[0], q[1] - a[1], q[2] - a[2]];
              const d1 = ab[0] * ap[0] + ab[1] * ap[1] + ab[2] * ap[2], d2 = ac[0] * ap[0] + ac[1] * ap[1] + ac[2] * ap[2];
              const d3 = ab[0] * ab[0] + ab[1] * ab[1] + ab[2] * ab[2], d4 = ab[0] * ac[0] + ab[1] * ac[1] + ab[2] * ac[2], d5 = ac[0] * ac[0] + ac[1] * ac[1] + ac[2] * ac[2];
              const den = d3 * d5 - d4 * d4;
              let u = den > 1e-14 ? (d5 * d1 - d4 * d2) / den : 0, v = den > 1e-14 ? (d3 * d2 - d4 * d1) / den : 0;
              u = Math.max(0, Math.min(1, u)); v = Math.max(0, Math.min(1 - u, v));
              const px = a[0] + ab[0] * u + ac[0] * v, py = a[1] + ab[1] * u + ac[1] * v, pz = a[2] + ab[2] * u + ac[2] * v;
              const d = Math.hypot(q[0] - px, q[1] - py, q[2] - pz);
              if (d < bestD) {
                bestD = d;
                bestP = [px, py, pz];
                const fn = [ab[1] * ac[2] - ab[2] * ac[1], ab[2] * ac[0] - ab[0] * ac[2], ab[0] * ac[1] - ab[1] * ac[0]];
                const fl = Math.hypot(fn[0], fn[1], fn[2]) || 1;
                bestN = [fn[0] / fl, fn[1] / fl, fn[2] / fl];
              }
            }
          }
          if (bestP && bestN && bestD < 0.012) {
            const rx = q[0] - bestP[0], ry = q[1] - bestP[1], rz = q[2] - bestP[2];
            const h = rx * bestN[0] + ry * bestN[1] + rz * bestN[2];
            const lat = Math.hypot(rx - bestN[0] * h, ry - bestN[1] * h, rz - bestN[2] * h);
            const minClear = 0.0008;
            if (h < minClear && lat < 0.008) {
              q[0] = bestP[0] + bestN[0] * minClear;
              q[1] = bestP[1] + bestN[1] * minClear;
              q[2] = bestP[2] + bestN[2] * minClear;
            }
          }
        };
        const shellHost = shellTrisForLining.length ? {
          x: x0,
          tris: shellTrisForLining,
          normalOf: (p: number) => shellNormals[p] ?? [0, 0, 1],
        } : undefined;
        const attachedLinings = attachedLiningPieces(attachedHosts, { turnUp: lining.turnUp, jump: lining.jump, maxDepthAt, keepClearOfShell, shellHost });
        const placedLining = new Map<string, (local: number) => number>();
        for (const lp of attachedLinings) {
          const fab = fabricOf(lp.name);
          const matName: FabricName = fab.material ?? lining.material;
          const pm = resolveClothMaterial(fabricMaterial(matName, fabrics), fab.materialOverrides);
          const grainDeg = settings.pieceGrains && Object.hasOwn(settings.pieceGrains, lp.name) ? settings.pieceGrains[lp.name] : (lp.grain ?? 0);
          const stretch = (pm.young * pm.thickness) / (material.young * material.thickness);
          const bendScale = clothBendRigidity(pm) / Math.max(1e-12, clothBendRigidity(material));
          const base = x0.length;
          const particleOf = (local: number) => base + local;
          placedLining.set(lp.name, particleOf);
          const particles: number[] = [];
          for (let i = 0; i < lp.start.length; i++) {
            x0.push(lp.start[i]);
            mass.push(0);
            particles.push(base + i);
            if (pm.damping !== material.damping) dampByParticle.set(base + i, pm.damping);
          }
          for (let q = 0; q < lp.tris.length; q += 3) {
            const [i, j, l] = [lp.tris[q], lp.tris[q + 1], lp.tris[q + 2]];
            tris.push(particleOf(i), particleOf(j), particleOf(l));
            for (const [a, b] of [[i, j], [j, l], [l, i]]) {
              const du = lp.uv[a][0] - lp.uv[b][0], dv = lp.uv[a][1] - lp.uv[b][1];
              edges.add(particleOf(a), particleOf(b), Math.hypot(du, dv), stretch * anisotropicEdgeScale(pm, du, dv, grainDeg));
            }
            addMass(particleOf(i), particleOf(j), particleOf(l), flatArea(lp.uv[i], lp.uv[j], lp.uv[l]), pm.arealDensity);
          }
          if (material.bending) addBends(lp.tris, lp.uv, particleOf, bends, bendScale);
          addLimits(lp.tris, lp.uv, particleOf, limits, pm, grainDeg);
          for (const tk of lp.tacks) tacks.push({ particle: particleOf(tk.local), tri: tk.tri, bary: tk.bary, offset: tk.offset });
          for (const [a, b] of lp.selfStitches) {
            const pa = particleOf(a), pb = particleOf(b);
            const gap = Math.hypot(x0[pa][0] - x0[pb][0], x0[pa][1] - x0[pb][1], x0[pa][2] - x0[pb][2]);
            addStitch(pa, pb, gap > 0.01 ? sewTime : 0);
          }
          groups.push({
            name: `${name}__${lp.name}`, role: 'lining',
            rgba: fab.rgba ?? lining.rgba,
            material: matName, particles, tris: lp.tris.slice(),
            flat: { uv: lp.uv.map(([u, v]) => [u, v]), outline: lp.outline.slice(), strain95: 0, edges: lp.edges.map((e) => ({ ...e })), ...(lp.mirror ? { mirror: lp.mirror } : {}), ...(grainDeg ? { grain: grainDeg } : {}) },
            ...(lining.pattern ? { pattern: lining.pattern } : {}),
            trims: [],
          });
        }
        for (const lp of attachedLinings) for (const j of lp.joinTo) {
          const a = placedLining.get(lp.name), b = placedLining.get(j.piece);
          if (a && b) {
            const pa = a(j.local), pb = b(j.at);
            const gap = Math.hypot(x0[pa][0] - x0[pb][0], x0[pa][1] - x0[pb][1], x0[pa][2] - x0[pb][2]);
            addStitch(pa, pb, gap > 0.025 ? sewTime : 0);
          }
        }
      }
    }
    if (anyShared && material.bending) addSeamBends(x0, tris, bends, bends);
    warnings.push(...garmentNameWarnings(settings, spec,
      [...shell.edges, ...shell.seams, ...(shell.marks ?? []), ...attachedMarkLines].map((l) => l.name),
      shell.seams.filter((sm) => !sm.open).map((sm) => sm.name),
      shell.panels.map((p) => p.name),
      groups.map((g) => g.name.slice(name.length + 2))));
  }

  if (spec.pieces?.length) {
    const findBodyForm = (list: SceneNode[], target: string): BodyFormMeasurements | undefined => {
      for (const sn of list) {
        if ((sn.name || sn.id) === target && sn.bodyForm) return sn.bodyForm;
        const sub = sn.children?.length ? findBodyForm(sn.children, target) : undefined;
        if (sub) return sub;
      }
      return undefined;
    };
    const sdfCache = new Map<BodyFormMeasurements, SdfGrid[]>();
    const formGrids = (m: BodyFormMeasurements): SdfGrid[] => {
      let grids = sdfCache.get(m);
      if (grids) return grids;
      grids = [];
      for (const g of bodyFormGeoms(m, 'form')) {
        if (g.type !== 'mesh' || !g.vertices || !g.faces) continue;
        const pts: number[][] = [];
        for (let i = 0; i < g.vertices.length; i += 3) pts.push([g.vertices[i], -g.vertices[i + 2], g.vertices[i + 1]]);
        grids.push(buildSdf(pts, g.faces));
      }
      sdfCache.set(m, grids);
      return grids;
    };
    /** Body form cross-section profile expanded radially to clear ALL body form parts (torso, neck, shoulders, arms, head). */
    const sdfClearedProfile = (mRaw: BodyFormMeasurements, z0: number, z1: number, zRef: number): { v: number; centreY: number; radii: number[] }[] => {
      const m = clampBodyForm(mRaw);
      const grids = formGrids(m);
      const prof = bodyFormProfile(m, Math.min(z0, z1), Math.max(z0, z1), zRef, 0.015);
      const hit: ContactOut = { d: 0, nx: 0, ny: 0, nz: 0 };
      const minSurfaceClear = 0.002;
      for (const row of prof) {
        const z = zRef + row.v;
        const n = row.radii.length;
        for (let i = 0; i < n; i++) {
          const th = (2 * Math.PI * i) / n;
          const c = Math.cos(th), s = Math.sin(th);
          let r = row.radii[i];
          // March radially outward until the ray clears every body part SDF (e.g. arms beside torso, shoulder caps).
          for (let it = 0; it < 16; it++) {
            const px = r * c, py = row.centreY + r * s;
            let bestD = Infinity;
            for (const gr of grids) {
              if (!gr.queryInto(px, py, z, hit)) continue;
              if (hit.d < bestD) bestD = hit.d;
            }
            if (!(bestD < minSurfaceClear)) break;
            r += Math.max(0.004, minSurfaceClear - bestD);
          }
          row.radii[i] = r;
        }
      }
      // Outward-only smoothing bridges sharp concave notches (e.g. armpit/torso-arm crevices)
      // without ever shrinking inside the body SDF, keeping spiral wraps smooth and crossing-free.
      for (let pass = 0; pass < 3; pass++) {
        for (const row of prof) {
          const n = row.radii.length;
          const prev = row.radii.slice();
          for (let i = 0; i < n; i++) {
            const avg = 0.5 * (prev[(i - 1 + n) % n] + prev[(i + 1) % n]);
            if (avg > row.radii[i]) row.radii[i] = avg;
          }
        }
        if (prof.length > 2) {
          const prevRows = prof.map((r) => r.radii.slice());
          for (let k = 1; k < prof.length - 1; k++) {
            const n = prof[k].radii.length;
            for (let i = 0; i < n; i++) {
              const avg = 0.5 * (prevRows[k - 1][i] + prevRows[k + 1][i]);
              if (avg > prof[k].radii[i]) prof[k].radii[i] = avg;
            }
          }
        }
      }
      return prof;
    };
    const resolvePlacement = (pl: ClothPlacement | undefined, pieceName: string, edges: { pts: [number, number][] }[]): ClothPlacement | undefined => {
      if (!pl || (pl.kind !== 'girth' && pl.kind !== 'wrap')) return pl;
      let formM = pl.form;
      if (pl.fitTo && !formM) {
        formM = findBodyForm(scene, pl.fitTo);
        if (!formM) throw new Error(`the cloth '${name}' piece '${pieceName}' is fitted to '${pl.fitTo}', which is not a body form here`);
        fitTo ??= pl.fitTo;
      }
      if (!formM) return pl;
      if (pl.kind === 'girth' && !pl.profile?.length) {
        const zRef = pl.origin?.[2] ?? 0;
        let vMin = Infinity, vMax = -Infinity;
        for (const e of edges) for (const [, v] of e.pts) { vMin = Math.min(vMin, v); vMax = Math.max(vMax, v); }
        if (!Number.isFinite(vMin)) { vMin = -0.1; vMax = 0.1; }
        const pitchPad = Math.abs(pl.pitch ?? 0) * 4;
        const m = clampBodyForm(formM);
        const z0 = Math.max(0.4, zRef + vMin - pitchPad - 0.04);
        const z1 = Math.min(m.height, zRef + vMax + pitchPad + 0.04);
        return { ...pl, form: formM, profile: sdfClearedProfile(formM, z0, z1, zRef) };
      }
      if (pl.kind === 'wrap' && Math.abs(pl.axis[2]) > 0.95 && Math.hypot(pl.axis[0], pl.axis[1], pl.axis[2]) > 0) {
        // Convert vertical form-fitted wrap to an SDF-cleared girth wrap so it conforms to torso/neck/arms cleanly.
        const zRef = pl.origin[2];
        let vMin = Infinity, vMax = -Infinity;
        for (const e of edges) for (const [, v] of e.pts) { vMin = Math.min(vMin, v); vMax = Math.max(vMax, v); }
        if (!Number.isFinite(vMin)) { vMin = -0.1; vMax = 0.1; }
        const pitchPad = Math.abs(pl.pitch ?? 0) * 4;
        const m = clampBodyForm(formM);
        const z0 = Math.max(0.4, zRef + vMin - pitchPad - 0.04);
        const z1 = Math.min(m.height, zRef + vMax + pitchPad + 0.04);
        const gap = pl.gap ?? 0.008;
        const prof = sdfClearedProfile(formM, z0, z1, zRef);
        // Honour explicit `radius` + `taper * v` as a lower bound if wider than the body section.
        for (const row of prof) {
          const minR = Math.max(1e-3, pl.radius + (pl.taper ?? 0) * row.v) - gap;
          for (let i = 0; i < row.radii.length; i++) if (row.radii[i] < minR) row.radii[i] = minR;
        }
        const thRef = Math.atan2(pl.ref[1], pl.ref[0]);
        const facing: 'front' | 'back' | 'left' | 'right' =
          Math.abs(thRef + Math.PI / 2) < Math.PI / 4 ? 'front'
          : Math.abs(thRef - Math.PI / 2) < Math.PI / 4 ? 'back'
          : Math.abs(thRef) < Math.PI / 4 ? 'left' : 'right';
        return {
          kind: 'girth',
          origin: pl.origin,
          profile: prof,
          form: formM,
          fitTo: pl.fitTo,
          facing,
          gap,
          ...(pl.layerOffset !== undefined ? { layerOffset: pl.layerOffset } : {}),
          ...(pl.pitch !== undefined ? { pitch: pl.pitch } : {}),
          ...(pl.startU !== undefined ? { startU: pl.startU } : {}),
          ...(pl.clockwise !== undefined ? { clockwise: pl.clockwise } : {}),
        };
      }
      return formM === pl.form ? pl : { ...pl, form: formM };
    };
    const resolvedPieces = spec.pieces.map((p) => {
      const placement = resolvePlacement(p.placement, p.name, p.edges);
      const start = resolvePlacement(p.start, p.name, p.edges);
      return placement === p.placement && start === p.start ? p : { ...p, placement, start };
    });
    const resolvedSpec = resolvedPieces.every((p, i) => p === spec.pieces![i]) ? spec : { ...spec, pieces: resolvedPieces };
    const mesh = meshCloth(resolvedSpec);
    const base: Record<string, number> = {};
    const priorFlat: { name: string; pts: number[][]; tris: number[]; thickness: number; min: number[]; max: number[] }[] = [];
    // Track vertices stitched between pairs of flat pieces so edge-to-edge seams are never pushed apart.
    const seamVerts = new Map<string, Set<number>>();
    for (const st of mesh.stitches) {
      if (st.a[0] === st.b[0]) continue;
      const k1 = `${st.a[0]}|${st.b[0]}`, k2 = `${st.b[0]}|${st.a[0]}`;
      (seamVerts.get(k1) ?? seamVerts.set(k1, new Set()).get(k1)!).add(st.a[1]);
      (seamVerts.get(k2) ?? seamVerts.set(k2, new Set()).get(k2)!).add(st.b[1]);
    }
    for (const p of resolvedPieces) {
      const m = mesh.pieces[p.name];
      base[p.name] = x0.length;
      const off = base[p.name], particleOf = (local: number) => off + local;
      // Its own fabric, else the cloth's as overridden: the bare named one undid the cloth's overrides here.
      const pm = p.material ? fabricMaterial(p.material, fabrics) : material, k = p.stiffnessScale ?? 1;
      const grainDeg = p.grain ?? spec.grain ?? 0;
      const stretch = (k * pm.young * pm.thickness) / (material.young * material.thickness), bend = (k * clothBendRigidity(pm)) / Math.max(1e-12, clothBendRigidity(material));
      const startPts = m.start.map((q) => q.slice());
      // Keep non-vertical form-wrapped pieces (e.g. tilted-axis wraps) clear of the body form SDF.
      const effPl = p.start ?? p.placement;
      if (effPl && effPl.kind === 'wrap' && effPl.form) {
        const grids = formGrids(effPl.form);
        const gap = effPl.gap ?? 0.008;
        let uMin = Infinity, uMax = -Infinity;
        for (const [u] of m.uv) { uMin = Math.min(uMin, u); uMax = Math.max(uMax, u); }
        const uSpan = Number.isFinite(uMin) ? uMax - uMin : 0;
        const pieceStep = (spec.spacing ?? DEFAULT_CLOTH_SPACING) * (p.spacingScale ?? 1);
        const approxR = Math.max(0.04, effPl.radius);
        const approxCircum = 2 * Math.PI * approxR;
        const spiralStep = effPl.layerOffset !== undefined
          ? Math.max(0, effPl.layerOffset)
          : (uSpan > approxCircum * 1.01 ? wrapSpiralStep(pm.thickness, pieceStep, approxR) : 0);
        const hit: ContactOut = { d: 0, nx: 0, ny: 0, nz: 0 };
        for (let i = 0; i < startPts.length; i++) {
          const q = startPts[i];
          const turns = spiralStep > 0 && approxCircum > 1e-4 ? Math.max(0, (m.uv[i][0] - uMin) / approxCircum) : 0;
          const targetGap = gap + turns * spiralStep;
          for (let it = 0; it < 4; it++) {
            let bestD = Infinity, bnx = 0, bny = 0, bnz = 0;
            for (const gr of grids) {
              if (!gr.queryInto(q[0], q[1], q[2], hit)) continue;
              if (hit.d < bestD) { bestD = hit.d; bnx = hit.nx; bny = hit.ny; bnz = hit.nz; }
            }
            if (!(bestD < targetGap)) break;
            const deficit = targetGap - bestD;
            q[0] += bnx * deficit; q[1] += bny * deficit; q[2] += bnz * deficit;
          }
        }
      }
      // Separate overlapping flat pieces (e.g. wrap-front panels or stacked skirt tiers in `spec.pieces`)
      // along the outward normal by thickness- and curvature-derived clearance so overlapping layers start with 0 crossings.
      if (priorFlat.length > 0 && startPts.length > 0) {
        const pMin = [Infinity, Infinity, Infinity], pMax = [-Infinity, -Infinity, -Infinity];
        for (const q of startPts) for (let c = 0; c < 3; c++) { if (q[c] < pMin[c]) pMin[c] = q[c]; if (q[c] > pMax[c]) pMax[c] = q[c]; }
        const wrapOrigin = effPl && (effPl.kind === 'girth' || effPl.kind === 'wrap') ? (effPl.origin ?? [0, 0, 0]) : null;
        const pieceStep = (spec.spacing ?? DEFAULT_CLOTH_SPACING) * (p.spacingScale ?? 1);
        let meanR = 0.12;
        if (wrapOrigin) {
          let rSum = 0;
          for (const q of startPts) rSum += Math.hypot(q[0] - wrapOrigin[0], q[1] - wrapOrigin[1]);
          meanR = Math.max(0.04, rSum / startPts.length);
        }
        const nearOut = [0, 0, 0];
        for (const pr of priorFlat) {
          const baseClear = stackLayerOffset(pr.thickness, pm.thickness);
          const sagClear = wrapOrigin ? wrapSpiralStep(0.5 * (pr.thickness + pm.thickness), pieceStep, meanR) : 0.004;
          const stackClear = Math.max(baseClear, sagClear);
          if (pMax[0] + stackClear < pr.min[0] || pr.max[0] + stackClear < pMin[0] ||
              pMax[1] + stackClear < pr.min[1] || pr.max[1] + stackClear < pMin[1] ||
              pMax[2] + stackClear < pr.min[2] || pr.max[2] + stackClear < pMin[2]) continue;
          const skip = new Set<number>(seamVerts.get(`${p.name}|${pr.name}`) ?? []);
          if (skip.size > 0) {
            // Also skip 1-ring neighbors of seam vertices so stitched edges stay smoothly joined.
            const ring = new Set<number>(skip);
            for (let t = 0; t < m.tris.length; t += 3) {
              const a = m.tris[t], b = m.tris[t + 1], c = m.tris[t + 2];
              if (skip.has(a) || skip.has(b) || skip.has(c)) { ring.add(a); ring.add(b); ring.add(c); }
            }
            for (const v of ring) skip.add(v);
          }
          let maxPush = 0;
          const pushes: { i: number; nx: number; ny: number; nz: number; push: number }[] = [];
          for (let i = 0; i < startPts.length; i++) {
            if (skip.has(i)) continue;
            const q = startPts[i];
            if (q[0] + stackClear < pr.min[0] || q[0] - stackClear > pr.max[0] ||
                q[1] + stackClear < pr.min[1] || q[1] - stackClear > pr.max[1] ||
                q[2] + stackClear < pr.min[2] || q[2] - stackClear > pr.max[2]) continue;
            let bestD2 = stackClear * stackClear;
            let bqx = 0, bqy = 0, bqz = 0, bnx = 0, bny = 0, bnz = 0, found = false;
            for (let t = 0; t < pr.tris.length; t += 3) {
              const a = pr.pts[pr.tris[t]], b = pr.pts[pr.tris[t + 1]], c = pr.pts[pr.tris[t + 2]];
              const tMinX = Math.min(a[0], b[0], c[0]) - stackClear, tMaxX = Math.max(a[0], b[0], c[0]) + stackClear;
              if (q[0] < tMinX || q[0] > tMaxX) continue;
              const tMinY = Math.min(a[1], b[1], c[1]) - stackClear, tMaxY = Math.max(a[1], b[1], c[1]) + stackClear;
              if (q[1] < tMinY || q[1] > tMaxY) continue;
              const tMinZ = Math.min(a[2], b[2], c[2]) - stackClear, tMaxZ = Math.max(a[2], b[2], c[2]) + stackClear;
              if (q[2] < tMinZ || q[2] > tMaxZ) continue;
              closestOnTri(q[0], q[1], q[2], a, b, c, nearOut);
              const dx = q[0] - nearOut[0], dy = q[1] - nearOut[1], dz = q[2] - nearOut[2];
              const d2 = dx * dx + dy * dy + dz * dz;
              if (d2 < bestD2) {
                bestD2 = d2;
                bqx = nearOut[0]; bqy = nearOut[1]; bqz = nearOut[2];
                const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
                const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
                bnx = uy * vz - uz * vy; bny = uz * vx - ux * vz; bnz = ux * vy - uy * vx;
                found = true;
              }
            }
            if (!found) continue;
            const nl = Math.hypot(bnx, bny, bnz);
            if (nl < 1e-12) continue;
            bnx /= nl; bny /= nl; bnz /= nl;
            // Orient normal outward: radially away from wrap/girth axis when wrapped, else +Z / existing side.
            if (wrapOrigin) {
              const rx = q[0] - wrapOrigin[0], ry = q[1] - wrapOrigin[1];
              if (bnx * rx + bny * ry < 0) { bnx = -bnx; bny = -bny; bnz = -bnz; }
            } else if (bnz < 0) {
              bnx = -bnx; bny = -bny; bnz = -bnz;
            }
            const sd = (q[0] - bqx) * bnx + (q[1] - bqy) * bny + (q[2] - bqz) * bnz;
            if (sd < stackClear) {
              const push = stackClear - sd;
              if (push > maxPush) maxPush = push;
              pushes.push({ i, nx: bnx, ny: bny, nz: bnz, push });
            }
          }
          if (maxPush > 0) {
            if (skip.size === 0 && wrapOrigin) {
              // Unsewn overlapping wrapped piece (e.g. wrap-skirt outer panel or flat tutu tier): lift uniformly radially outward
              // so there is no jagged step crossing the inner panel's boundary edge.
              for (const q of startPts) {
                const rx = q[0] - wrapOrigin[0], ry = q[1] - wrapOrigin[1];
                const rl = Math.hypot(rx, ry);
                if (rl > 1e-6) { q[0] += (rx / rl) * maxPush; q[1] += (ry / rl) * maxPush; }
              }
            } else {
              for (const { i, nx, ny, nz, push } of pushes) {
                const q = startPts[i];
                q[0] += nx * push; q[1] += ny * push; q[2] += nz * push;
              }
            }
          }
        }
      }
      const fMin = [Infinity, Infinity, Infinity], fMax = [-Infinity, -Infinity, -Infinity];
      for (const q of startPts) for (let c = 0; c < 3; c++) { if (q[c] < fMin[c]) fMin[c] = q[c]; if (q[c] > fMax[c]) fMax[c] = q[c]; }
      priorFlat.push({ name: p.name, pts: startPts, tris: m.tris, thickness: pm.thickness, min: fMin, max: fMax });
      for (const q of startPts) { x0.push(toWorld(q)); mass.push(0); }
      for (let t = 0; t < m.tris.length; t += 3) {
        const [i, j, l] = [m.tris[t], m.tris[t + 1], m.tris[t + 2]];
        tris.push(off + i, off + j, off + l);
        for (const [a, b] of [[i, j], [j, l], [l, i]]) {
          const du = m.uv[a][0] - m.uv[b][0], dv = m.uv[a][1] - m.uv[b][1];
          edges.add(off + a, off + b, Math.hypot(du, dv), stretch * anisotropicEdgeScale(pm, du, dv, grainDeg));
        }
        const mm = (pm.arealDensity * flatArea(m.uv[i], m.uv[j], m.uv[l])) / 3;
        mass[off + i] += mm; mass[off + j] += mm; mass[off + l] += mm;
      }
      if (material.bending) addBends(m.tris, m.uv, particleOf, bends, bend);
      addLimits(m.tris, m.uv, particleOf, limits, pm, grainDeg);
      const edgeLines = Object.entries(m.edgeVerts).flatMap(([ename, path]) =>
        path.slice(1).map((b, k) => ({ name: ename, path: [path[k], b] })),
      );
      const trims: ClothTrim[] = p.trims?.length
        ? trimPoints(m.start, edgeLines, p.trims, m.tris).flatMap((pl) => placedTrim(pl, (q) => q) ?? [])
        : [];
      const needHost = p.trims?.some((tr) => tr.scatter) || !!p.motifs?.length;
      const pieceHost: HostPanel | undefined = needHost ? (() => {
        const pNormals = vertexNormals(m.start, m.tris, world);
        return {
          name: p.name,
          uv: m.uv,
          tris: m.tris,
          particles: m.uv.map((_, i) => off + i),
          normal: (l: number) => pNormals[l] ?? [0, 0, 1],
        };
      })() : undefined;
      if (pieceHost && p.trims?.some((tr) => tr.scatter)) {
        const sc = scatterTrimsOnPanels([pieceHost], x0, p.trims, TRIM_DEFAULTS, undefined, toWorld).get(0);
        if (sc?.length) trims.push(...sc);
      }
      groups.push({
        name: `${name}__${p.name}`, rgba: p.rgba ?? [0.25, 0.5, 0.85, 1], material: p.material ?? materialName,
        particles: m.uv.map((_, i) => off + i), tris: m.tris.slice(),
        // Its flat shape, for a print's coordinates and the pattern.
        flat: { uv: m.uv.map(([u, vv]) => [u, vv]), outline: p.edges.flatMap((e) => m.edgeVerts[e.id].slice(0, -1)), ...(m.holeVerts?.length ? { holes: m.holeVerts.map((h) => h.slice()) } : {}), strain95: 0, ...(trims.length ? { marks: trims } : {}), ...(grainDeg ? { grain: grainDeg } : {}) },
        ...(trims.length ? { trims } : {}),
        // Only a piece's own print rides on its group; the cloth's is read from the node.
        ...(p.pattern ? { pattern: p.pattern } : {}),
      });
      if (pm.damping !== material.damping) {
        for (let i = 0; i < m.uv.length; i++) dampByParticle.set(off + i, pm.damping);
      }
      if (pieceHost && p.motifs?.length) {
        const pieceSpacing = (spec.spacing ?? DEFAULT_CLOTH_SPACING) * (p.spacingScale ?? 1);
        for (const motifPiece of pieceMotifPieces(p.motifs, pieceHost, x0, pieceSpacing, toWorld)) {
          const mBase = x0.length;
          const mParticleOf = (local: number) => mBase + local;
          const mMat = motifPiece.material ? fabricMaterial(motifPiece.material, fabrics) : pm;
          const mStretch = (mMat.young * mMat.thickness) / (material.young * material.thickness);
          const mBend = clothBendRigidity(mMat) / Math.max(1e-12, clothBendRigidity(material));
          for (const q of motifPiece.start) {
            if (mMat.damping !== material.damping) dampByParticle.set(x0.length, mMat.damping);
            x0.push(q);
            mass.push(0);
          }
          for (let t = 0; t < motifPiece.tris.length; t += 3) {
            const [i, j, l] = [motifPiece.tris[t], motifPiece.tris[t + 1], motifPiece.tris[t + 2]];
            tris.push(mBase + i, mBase + j, mBase + l);
            for (const [a, b] of [[i, j], [j, l], [l, i]]) {
              const du = motifPiece.uv[a][0] - motifPiece.uv[b][0], dv = motifPiece.uv[a][1] - motifPiece.uv[b][1];
              edges.add(mBase + a, mBase + b, Math.hypot(du, dv), mStretch * anisotropicEdgeScale(mMat, du, dv, 0));
            }
            const mm = (mMat.arealDensity * flatArea(motifPiece.uv[i], motifPiece.uv[j], motifPiece.uv[l])) / 3;
            mass[mBase + i] += mm; mass[mBase + j] += mm; mass[mBase + l] += mm;
          }
          if (material.bending) addBends(motifPiece.tris, motifPiece.uv, mParticleOf, bends, mBend, motifPiece.pressed ? motifPiece.start : undefined);
          addLimits(motifPiece.tris, motifPiece.uv, mParticleOf, limits, mMat, 0);
          for (const tk of motifPiece.tacks) tacks.push({ particle: mBase + tk.local, tri: tk.tri, bary: tk.bary, offset: tk.offset, lift: tk.lift });
          groups.push({
            name: `${name}__${motifPiece.name}`,
            rgba: motifPiece.rgba,
            material: motifPiece.material ?? p.material ?? materialName,
            particles: motifPiece.uv.map((_, i) => mBase + i),
            tris: motifPiece.tris.slice(),
            flat: { uv: motifPiece.uv.map(([u, vv]) => [u, vv]), outline: motifPiece.outline.slice(), strain95: 0, ...(motifPiece.source ? { source: motifPiece.source } : {}) },
          });
        }
      }
    }
    for (const s of mesh.stitches) addStitch(base[s.a[0]] + s.a[1], base[s.b[0]] + s.b[1], sewTime);
    for (const el of spec.elastics ?? []) {
      const ch = chain(Array.isArray(el.along) ? el.along : [el.along], mesh.pieces);
      const run = ch.map((pt) => base[pt.piece] + pt.id);
      const closed = run.length > 2 && run[0] === run[run.length - 1];
      addElasticRun(closed ? run.slice(0, -1) : run, closed, el);
    }
    for (const t of mesh.ties) {
      const tie = spec.ties![t.tie];
      const cum = [0];
      if (tie.toLine !== undefined && t.verts.length > 1) {
        for (let k = 1; k < t.verts.length; k++) {
          const a = x0[base[t.piece] + t.verts[k - 1]], b = x0[base[t.piece] + t.verts[k]];
          cum.push(cum[k - 1] + Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]));
        }
      }
      const totalLen = cum[cum.length - 1] || 0;
      t.verts.forEach((vtx, k) => ties.push({
        name: tie.name ?? `${name} tie ${t.tie + 1}${t.verts.length > 1 ? `.${k + 1}` : ''}`,
        particle: base[t.piece] + vtx,
        body: tie.to ?? null,
        cloth: tie.toCloth ?? null,
        anchor: tie.anchor && t.verts.length === 1 ? tie.anchor.slice(0, 3) : null,
        ...(tie.toLine !== undefined ? {
          toLine: tie.toLine,
          ...(tie.toSpan ? { toSpan: tie.toSpan } : {}),
          ...(tie.reverse !== undefined ? { reverse: tie.reverse } : {}),
          lineGroup: `${t.tie}:0`,
          lineFraction: t.verts.length > 1 ? (totalLen > 1e-12 ? cum[k] / totalLen : k / (t.verts.length - 1)) : (tie.at ?? 0.5),
          lineClosed: false,
        } : {}),
      }));
    }
  }
  // Named-line ties (e.g. sewing across two garments along 'hem', 'waist', 'neckline', or a custom curve).
  if (spec.ties?.some((t) => t.line !== undefined)) {
    const posOf = (p: number): [number, number, number] => wornPosByLineParticle?.get(p) ?? [x0[p][0], x0[p][1], x0[p][2]];
    spec.ties.forEach((tie, ti) => {
      if (tie.line === undefined) return;
      if (!garmentLines?.length) {
        warnings.push(`ties[${ti}].line '${tie.line}' names no line (this cloth has no named lines).`);
        return;
      }
      const runs = chainLineRuns(garmentLines, tie.line);
      if (!runs.length) {
        const available = [...new Set(garmentLines.map((l) => l.name))].sort().join(', ');
        warnings.push(`ties[${ti}].line '${tie.line}' names no line of this garment (its lines: ${available}).`);
        return;
      }
      runs.forEach(({ run, closed }, runIdx) => {
        let samples = sampleLineRun(run, closed, posOf, tie.span);
        if (tie.at !== undefined && samples.length > 1) {
          const want = Math.max(0, Math.min(1, tie.at));
          let best = 0, bd = Infinity;
          for (let k = 0; k < samples.length; k++) {
            const d = Math.abs(samples[k].u - want);
            if (d < bd) { bd = d; best = k; }
          }
          samples = [samples[best]];
        }
        const fullLoop = closed && (!tie.span || (tie.span[1] - tie.span[0] >= 1 - 1e-9));
        samples.forEach(({ particle, u }, k) => ties.push({
          name: tie.name ?? `${name} tie ${ti + 1}${samples.length > 1 ? `.${k + 1}` : ''}`,
          particle,
          body: tie.to ?? null,
          cloth: tie.toCloth ?? null,
          anchor: tie.anchor && samples.length === 1 ? tie.anchor.slice(0, 3) : null,
          ...(tie.toLine !== undefined ? {
            toLine: tie.toLine,
            ...(tie.toSpan ? { toSpan: tie.toSpan } : {}),
            ...(tie.reverse !== undefined ? { reverse: tie.reverse } : {}),
            lineGroup: `${ti}:${runIdx}`,
            lineFraction: u,
            lineClosed: fullLoop,
          } : {}),
        }));
      });
    });
  }
  const [edgePairs, edgeRest, edgeMin] = edges.flat();
  const [limitPairs, limitRest] = limits.flat();
  const x = new Float64Array(x0.length * 3);
  x0.forEach((p, i) => { x[3 * i] = p[0]; x[3 * i + 1] = p[1]; x[3 * i + 2] = p[2]; });
  // A point of it by its piece and where on the piece's flat pattern: the group, its point there.
  const pointOf = (pt: { piece: string; at: [number, number] }): { group: ClothRenderGroup; local: number } | null => {
    const grp = groups.find((g) => g.name === `${name}__${pt.piece}`);
    if (!grp?.flat) return null;
    let best = -1, bd = Infinity;
    grp.flat.uv.forEach((q, k) => { const d = (q[0] - pt.at[0]) ** 2 + (q[1] - pt.at[1]) ** 2; if (d < bd) { bd = d; best = k; } });
    return best >= 0 ? { group: grp, local: best } : null;
  };
  // Fastened: each pair held together, drawn closed over the sew time; what fastens them drawn on the first.
  for (const fa of spec.fasten ?? []) {
    const a = pointOf(fa.a), b = pointOf(fa.b);
    if (!a || !b) continue;
    const pa = a.group.particles[a.local], pb = b.group.particles[b.local];
    addStitch(pa, pb, sewTime);
    if (!fa.trim) continue;
    // On the face away from what it fastens to (a clasp on the outside of a
    // flap): where that is as they start, against the way the first point's
    // cloth faces as drawn (a plain piece's winding says nothing of outside).
    const nrm = [0, 0, 0];
    for (let t = 0; t < tris.length; t += 3) {
      if (tris[t] !== pa && tris[t + 1] !== pa && tris[t + 2] !== pa) continue;
      const [i, j, k] = [tris[t], tris[t + 1], tris[t + 2]].map((q) => 3 * q);
      const u = [x[j] - x[i], x[j + 1] - x[i + 1], x[j + 2] - x[i + 2]], v = [x[k] - x[i], x[k + 1] - x[i + 1], x[k + 2] - x[i + 2]];
      nrm[0] += u[1] * v[2] - u[2] * v[1]; nrm[1] += u[2] * v[0] - u[0] * v[2]; nrm[2] += u[0] * v[1] - u[1] * v[0];
    }
    const toward = (x[3 * pb] - x[3 * pa]) * nrm[0] + (x[3 * pb + 1] - x[3 * pa + 1]) * nrm[1] + (x[3 * pb + 2] - x[3 * pa + 2]) * nrm[2];
    (a.group.trims ??= []).push({ kind: fa.trim.kind, particle: a.local, size: fa.trim.size ?? TRIM_DEFAULTS[fa.trim.kind].size, ...(fa.trim.height !== undefined ? { height: fa.trim.height } : {}), rgba: fa.trim.rgba ?? TRIM_DEFAULTS[fa.trim.kind].rgba, ...(toward > 0 ? { flip: true } : {}) });
  }
  // Its arrangement: each pull's point found on its piece's flat pattern.
  const pulls: { particle: number; to: number[]; via?: number[][] }[] = [];
  for (const pl of spec.arrange ?? []) {
    if (!('at' in pl)) continue;
    const pt = pointOf(pl);
    if (pt) pulls.push({ particle: pt.group.particles[pt.local], to: toWorld(pl.to), ...(pl.via?.length ? { via: pl.via.map(toWorld) } : {}) });
  }
  // Pushed-back fitted pieces (GarmentAttachment.pushedBack, e.g. a hood with up: false)
  // are draped directly down behind their line at start in garmentAttached.ts (no pre-start yank pull).
  if (!fitTo && ties.length) {
    const findFitTo = (list: SceneNode[], target: string): string | undefined => {
      for (const sn of list) {
        if ((sn.name || sn.id) === target && sn.cloth?.garment?.fitTo) return sn.cloth.garment.fitTo;
        const sub = sn.children?.length ? findFitTo(sn.children, target) : undefined;
        if (sub) return sub;
      }
      return undefined;
    };
    for (const t of ties) {
      if (t.cloth) { fitTo = findFitTo(scene, t.cloth); if (fitTo) break; }
    }
  }
  const particleDamping = dampByParticle.size
    ? Float64Array.from({ length: x0.length }, (_, i) => dampByParticle.get(i) ?? material.damping)
    : undefined;
  return {
    name, ...(drop.length ? { drop } : {}), ...(pulls.length ? { pulls } : {}), material, layer: spec.layer ?? 0,
    ...(fitTo ? { fitTo } : {}), ...(loose ? { loose: true } : {}), ...(laidOut ? { laidOut: true } : {}), ...(garmentParts?.length ? { parts: garmentParts } : {}), ...(draftedAtElbow ? { draftedAtElbow: true } : {}),
    outward: !!spec.garment, selfCollide: spec.selfCollide !== false, sewTime,
    x0: x, invMass: Float64Array.from(mass, (m) => (m > 0 ? 1 / m : 0)),
    ...(particleDamping ? { particleDamping } : {}),
    tris, overlayTrisStart, edges: edgePairs, edgeRest, edgeMin, edgeStiffness: edges.scales(),
    elastics, elasticRest, elasticFlat, elasticAlpha,
    bends: bends.quads, bendWeights: bends.weights, bendArea: bends.area, bendEdgeLen: bends.edgeLen, bendRest: bends.rest, bendSign: bends.sign, bendStiffness: bends.scale,
    limits: limitPairs, limitRest,
    stitches, stitchSew, ...(zips.length ? { zips } : {}), tacks, ties, groups, ...(boards.length ? { boards } : {}),
    ...(rods.links.length ? { rods } : {}),
    ...(garmentLines ? { lines: garmentLines } : {}),
    ...(warnings.length ? { warnings } : {}),
  };
}

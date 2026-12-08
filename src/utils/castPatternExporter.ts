// ---------------------------------------------------------------------------
// Casting — the pattern, not the part
// ---------------------------------------------------------------------------
//
// The other exports hand you the part. This one hands you the *pattern*: the
// printed positive that ends up as a cavity with metal in it. Two routes to
// that cavity, and the pattern differs between them:
//
//   - Sand. The pattern is rammed in sand and pulled back out, so it is
//     reusable, it has to draw, and the gating is rammed in alongside it.
//   - Lost PLA. The pattern is invested in plaster and burnt out, so it is
//     consumed, it never has to draw — undercuts are free — and the gating has
//     to be fused to it, because there is nothing else holding it in place.
//
// A pattern is not the part. Three things separate them:
//
//   - It is scaled up by the metal's shrink allowance, because metal contracts
//     as it freezes, so a pattern the size of the part casts a part that is
//     too small.
//   - It carries the gating: a sprue to pour down, a runner along the parting
//     line, a gate into the cavity, and a riser to feed the shrinkage. Printed
//     as one piece with the part, ramming sand around it forms the channels.
//   - In sand, it has to *draw* from the ram, so anything that overhangs the
//     pull direction locks it in. That is the same analysis the mill uses to
//     find what it cannot reach, run here to find what will not pull. In lost
//     PLA nothing pulls, so the same number stops being a defect and becomes
//     the reason to have chosen burnout: it is reported either way, and only
//     the sand route treats it as a problem.
//
// The pattern is meant to be 3D printed, so the printer imposes no shape limit;
// in sand the only geometry rule is that it draws. Everything here is
// millimetres, and for sand the pull is straight up (+Z) from a flat parting
// plane, which suits the flat-backed, convex-ish patterns that route is for.
// Undercuts are reported here, not fixed. Draft and edge breaks are put into the
// model itself by "Prepare for casting" (utils/castPrep.ts), so the plain STL
// export carries them too; this reads `scene.castPrep` only to part where the
// draft was tapered from.

import * as THREE from 'three';
import type { SceneGraph } from '../types/scene';
import { collectSceneTriangles } from './contourSliceExporter';
import { draftTriangles } from './castPrep';
import { sampleColumns } from './partColumns';
import { rotateTrisToPullZ, type CardinalPullDirection } from './pullAxis';

import { castMaterial, castMetal } from './castMaterials';
import { thinnestWall } from './dfm';
import { planBurnoutVents } from './trappedAir';

/**
 * Which of the two routes the pattern is being printed for. They share the
 * shrink allowance, the weight arithmetic and the sprue sizing, and differ in
 * everything the pattern is shaped for.
 */
export type CastMethod = 'sand' | 'lost-pla';

export const CAST_METHODS: { id: CastMethod; label: string; blurb: string }[] = [
  {
    id: 'sand',
    label: 'Sand',
    blurb: 'Ram sand around a reusable printed pattern, pull it out, pour into the hollow.',
  },
  {
    id: 'lost-pla',
    label: 'Lost PLA',
    blurb: 'Invest the printed pattern in plaster, burn it out, pour into the space it left.',
  },
];


export interface CastOptions {
  /** Sand (draw the pattern back out) or lost PLA (burn the pattern out). */
  method: CastMethod;
  /** Which metal, which sets shrink, density and the pour-temperature note. */
  metalId: string;
  /**
   * Parting plane height in mm, measured from the part's base, or 'auto' to
   * search a few heights and take whichever leaves the least material trapped.
   */
  partingFromBaseMm: number | 'auto';
  /**
   * Print the feed system as part of the pattern: in sand the sprue, runner,
   * gate and riser that ramming forms into channels; in lost PLA the sprue,
   * pouring cup and vents fused to the pattern, which burn out with it.
   */
  addGating: boolean;
  /** Sprue diameter, mm. 0 sizes the choke from the fill rate the casting needs. */
  sprueDiaMm: number;
  /**
   * Riser diameter, mm. 0 derives one from the casting's modulus — and may
   * decide the part does not need a riser at all.
   */
  riserDiaMm: number;
  /** A riser feeds shrinkage; leave it off only for the thinnest, flattest parts. */
  addRiser: boolean;
  /**
   * Sand: total Cope + Drag flask height, mm (assuming cope and drag are equal
   * height, e.g. 100 mm for two 50 mm frames). 0 sizes the sprue from the part
   * height (`max(part, 20) + 15 mm`); when > 0, the sprue reaches the top of
   * the cope (`partingZ + copeDragHeightMm / 2`) and warns if the part or riser
   * does not fit inside the cope/drag halves.
   */
  copeDragHeightMm: number;
  /**
   * Draft on the printed pattern, degrees, tapered from the parting plane. The
   * model is left as it is. Ignored when Prepare for Casting has already put
   * draft into the model, so it is never applied twice.
   */
  draftDeg: number;
  /** How pattern draft tapers: 'add' (default, grows at parting), 'remove' (shrinks away from parting), or 'centre' (half each). */
  draftMode?: 'add' | 'remove' | 'centre';
  /** Shrink allowance to grow the pattern by, %, in place of the metal's own. */
  shrinkPercent?: number;
  /**
   * Where the sprue / gate goes, in plan, scene mm (world frame).
   * - Lost PLA: fused onto the nearest metal (null = over the heaviest section).
   * - Sand: snaps the gate to the nearest parting-line edge and stands the
   *   downsprue off in the outward direction, with the riser on the opposite
   *   side unless `riserAtMm` is also set (null = gate at the far end from the
   *   riser).
   */
  sprueAtMm?: [number, number] | null;
  /**
   * Sand only: where the riser / vent goes, in plan, scene mm (world frame).
   * Snaps the riser neck to the nearest parting-line edge and stands the riser
   * off in the outward direction (null = beside the heaviest section, opposite
   * the sprue).
   */
  riserAtMm?: [number, number] | null;
  /** Sand only: 'blind' (default, 1.5x diameter capped at cope top) or 'open' (extends flush to cope top). */
  riserType?: 'blind' | 'open';
  /** Sand only: flare a pouring cup / basin at the top of the downsprue. */
  pouringCup?: boolean;
  /** Sand only: split a mid-parted pattern at the parting plane into cope & drag halves lying flat on Z = 0. */
  splitPattern?: boolean;
  /**
   * Sand only: how the downsprue and an open riser are printed. 'loose'
   * (default): as pins laid out on the bed beside the pattern, each standing
   * on a short stub left on the pattern while the cope is rammed and lifted
   * out before the cope comes off. 'fused': in one piece with the pattern,
   * which then cannot leave the cope without dragging each pin's wide top
   * down through its own bore.
   */
  sandPins?: 'loose' | 'fused';
  /** Pull / pour axis (default '+z'). Rotates the part into the canonical +Z pull frame before planning. */
  pullDirection?: CardinalPullDirection;
  /** Lost PLA only: whether to add automatic air-vent rods (default true). */
  includeVents?: boolean;
  /** Lost PLA only: override vent rod diameter in mm (0 = auto 3-4 mm). */
  ventDiaMm?: number;
  /** Lost PLA only: maximum number of vent rods to place (default 12). */
  maxVents?: number;
}

export const DEFAULT_CAST_OPTIONS: CastOptions = {
  method: 'sand',
  metalId: 'aluminium',
  partingFromBaseMm: 'auto',
  addGating: true,
  sprueDiaMm: 0,
  riserDiaMm: 0,
  addRiser: true,
  copeDragHeightMm: 100,
  draftDeg: 0,
};

const lastPlanned: Partial<Record<CastMethod, CastOptions>> = {};

/** Saves the pattern options last planned with (the Sand or Lost PLA tab, or physics_export_cast), per method. */
export function rememberCastOptions(options: CastOptions): void {
  lastPlanned[options.method] = { ...options };
}

/** Returns the pattern options last planned with for this method, or null when none has been this session. */
export function lastCastOptions(method: CastMethod): CastOptions | null {
  const o = lastPlanned[method];
  return o ? { ...o } : null;
}

export interface CastSummary {
  method: CastMethod;
  methodLabel: string;
  metalLabel: string;
  shrinkPercent: number;
  /** Plan-view and height of the pattern as it will print, mm. */
  patternSizeMm: { x: number; y: number; z: number };
  /** The finished part's size after shrink, mm. */
  partSizeMm: { x: number; y: number; z: number };
  partVolumeMm3: number;
  /** What the metal in the finished part weighs, grams. */
  castWeightG: number;
  /** Plus the gating, which is remelted; a rough guide to how much to pour. */
  pourWeightG: number;
  /** Volume of the sprue, runner, gate and riser actually printed, mm³ — the
   * metal that fills the channels rather than the part. Carried separately so
   * the pour weight can be checked against the rig instead of taken on faith.
   */
  gatingVolumeMm3: number;
  sprueDiaMm: number;
  /** Sand: total height of the printed down-sprue from Z = 0, mm. */
  sprueHeightMm: number;
  /** Sand: total Cope + Drag flask height planned for (0 when auto-sized from part), mm. */
  copeDragHeightMm: number;
  riserDiaMm: number;
  /**
   * Where the metal enters the casting, in pattern coordinates (plan, mm from
   * the pattern's centre). In sand that is the point on the parting plane the
   * runner gates into; in lost PLA it is where the sprue is fused on. It is on
   * metal by construction — it is read off the sampled columns — which is the
   * whole reason it is reported: a gate that ends in mid-air is the failure
   * this went looking for.
   */
  gateAtMm: { x: number; y: number };
  /** Where the sprue/gate attaches to the part, in plan, scene mm (what sprueAtMm takes). */
  sprueAtSceneMm?: [number, number];
  /** Sand: where the riser/vent neck attaches to the part, in plan, scene mm (what riserAtMm takes). */
  riserAtSceneMm?: [number, number];
  /**
   * Lost PLA: where each vent rod leaves the casting (pattern coordinates, mm,
   * Z from the base): one per pocket that would hold air, and one at the far
   * end of a casting that reaches well away from the sprue. Empty when the
   * sprue vents it all, or with no gating.
   */
  ventsMm: { x: number; y: number; z: number; reason: 'pocket' | 'far-end' }[];
  /** Lost PLA: pockets left without a vent — none fits clear of the sprue, or the feature is too fine for one (both also warned of). */
  unventedPockets: number;
  partingFromBaseMm: number;
  /** The parting plane as a world height, metres — what castPrep tapers draft from. */
  partingWorldZ: number;
  /** Draft the model carries from "Prepare for casting", degrees; 0 for none. */
  draftDeg: number;
  /** Edge breaks the model carries from it, mm; null for none. */
  edgesMm: { chamferMm: number; filletMm: number } | null;
  pourC: number;
  /**
   * Share of the part's volume that overhangs a straight upward pull. In sand
   * that material will not draw and the casting is in trouble; in lost PLA
   * nothing is pulled, so the same figure is just a note on what the burnout
   * route is buying. 0 for a flat-backed convex part.
   */
  undrawablePercent: number;
  /**
   * Lost PLA only: the flask to invest in, and the investment to mix for it.
   * The flask is sized to leave a hand's width of plaster around the pattern —
   * 12 mm at the sides and under the base, which is the usual minimum before
   * the shell starts blowing out — and the mix is what fills it around the
   * pattern at the standard 100:40 powder-to-water ratio.
   */
  flaskDiaMm: number;
  flaskHeightMm: number;
  investmentPowderG: number;
  investmentWaterG: number;
  /** Lost PLA only: roughly what the pattern costs in filament, grams. */
  patternPlasticG: number;
  /** Sand: true when splitPattern split the pattern into cope and drag halves at the parting plane. */
  splitPattern?: boolean;
  /**
   * Sand with gating: the pins printed loose (laid out on the bed in
   * patternStl and pinsStl), each with its height and widest diameter, mm.
   * Empty when the sprue and riser are fused to the pattern.
   */
  loosePins?: { name: 'sprue' | 'riser'; heightMm: number; diaMm: number }[];
  /** Pull direction used for analysis & pattern orientation. */
  pullDirection?: CardinalPullDirection;
}

export interface CastResult {
  success: boolean;
  error?: string;
  warnings: string[];
  /** The pattern, gating and all, as a binary STL to print (plated cope+drag pair when splitPattern is true). */
  patternStl: Uint8Array;
  /** Sand with splitPattern=true: cope half lying flat on Z = 0. */
  copeStl?: Uint8Array;
  /** Sand with splitPattern=true: drag half flipped flat on Z = 0. */
  dragStl?: Uint8Array;
  /** Sand with loose pins: the pins alone, upside down on Z = 0 in a row. */
  pinsStl?: Uint8Array;
  /**
   * Sand with loose pins: the rig as it is rammed, the unsplit pattern with
   * its pins standing on their stubs; what the flask and pour are simulated
   * round. Absent when there are no loose pins: patternStl is that already.
   */
  rigStl?: Uint8Array;
  summary: CastSummary;
}

/** Tapers each solid of a soup on its own, so each leans from its own top and bottom. */
function draftSolids(
  part: Float64Array,
  solidIds: number[],
  p: { deg: number; mode: 'add' | 'remove' | 'centre'; partingZ: number },
): { part: Float64Array; solidIds: number[] } {
  const bySolid = new Map<number, number[]>();
  for (let t = 0, i = 0; i + 8 < part.length; i += 9, t++) {
    const id = solidIds[t] ?? 0;
    let list = bySolid.get(id);
    if (!list) bySolid.set(id, (list = []));
    for (let k = 0; k < 9; k++) list.push(part[i + k]);
  }
  const out: number[] = [];
  const ids: number[] = [];
  for (const [id, tris] of bySolid) {
    const { positions, faces } = draftTriangles(tris, p);
    for (let f = 0; f < faces.length; f += 3) {
      for (let v = 0; v < 3; v++) {
        const at = faces[f + v] * 3;
        out.push(positions[at], positions[at + 1], positions[at + 2]);
      }
      ids.push(id);
    }
  }
  return { part: Float64Array.from(out), solidIds: ids };
}

/** Beyond this the draw analysis costs more than the extra fidelity is worth. */
const MAX_ANALYSIS_CELLS = 120_000;
/** The widest sand riser stood up beside a pattern, mm. */
const MAX_FEEDER_DIA_MM = 40;
/**
 * The widest burnout sprue sized to feed, mm. A feed path is never as wide as
 * the lump it feeds (a ball's is 0.73 of it), so this only stops a flask-sized rod.
 */
const MAX_BURNOUT_SPRUE_MM = 60;
/** More trapped pockets than this and the part wants standing another way, not venting. */
const MAX_BURNOUT_VENTS = 12;
/**
 * A pocket whose air stands less than this deep, mm, is left to the
 * investment: burnt out, it is porous enough to breathe a skin that thin, and
 * venting it would stud a relief with a rod on every hilltop. A silicone mold
 * breathes not at all, which is why its vents take every pocket.
 */
const MIN_BURNOUT_POCKET_MM = 1;
/**
 * Air past this much, mm³, is vented however shallow it stands: a broad flat
 * that the investment would need too long to breathe out while the metal is
 * still running.
 */
const MIN_BURNOUT_AIR_MM3 = 500;

/** Signed volume of a triangle soup (9 numbers per tri), mm³. */
function triSoupVolume(tris: Float64Array, solidIds?: number[]): number {
  if (solidIds && solidIds.length > 0) {
    const byId = new Map<number, number>();
    for (let i = 0, t = 0; i < tris.length; i += 9, t++) {
      const id = solidIds[t] ?? 0;
      const ax = tris[i], ay = tris[i + 1], az = tris[i + 2];
      const bx = tris[i + 3], by = tris[i + 4], bz = tris[i + 5];
      const cx = tris[i + 6], cy = tris[i + 7], cz = tris[i + 8];
      const dv = ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx);
      byId.set(id, (byId.get(id) ?? 0) + dv);
    }
    let total = 0;
    for (const v of byId.values()) total += Math.abs(v) / 6;
    return total;
  }
  let v = 0;
  for (let i = 0; i < tris.length; i += 9) {
    const ax = tris[i], ay = tris[i + 1], az = tris[i + 2];
    const bx = tris[i + 3], by = tris[i + 4], bz = tris[i + 5];
    const cx = tris[i + 6], cy = tris[i + 7], cz = tris[i + 8];
    v += ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx);
  }
  return Math.abs(v) / 6;
}

/** Surface area of a triangle soup (9 numbers per tri), mm². */
function triSoupArea(tris: Float64Array): number {
  let a = 0;
  for (let i = 0; i < tris.length; i += 9) {
    const ux = tris[i + 3] - tris[i], uy = tris[i + 4] - tris[i + 1], uz = tris[i + 5] - tris[i + 2];
    const vx = tris[i + 6] - tris[i], vy = tris[i + 7] - tris[i + 1], vz = tris[i + 8] - tris[i + 2];
    a += Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx);
  }
  return a / 2;
}

/** Appends one triangle (three points) to a growing list. */
function pushTri(out: number[], a: number[], b: number[], c: number[]): void {
  out.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
}

/** A vertical cylinder (axis along Z) as a fan of triangles. */
function appendCylinder(out: number[], cx: number, cy: number, z0: number, z1: number, r: number, seg = 24): void {
  const top = [cx, cy, z1];
  const bot = [cx, cy, z0];
  for (let i = 0; i < seg; i++) {
    const a0 = (i / seg) * 2 * Math.PI;
    const a1 = ((i + 1) / seg) * 2 * Math.PI;
    const p0 = [cx + r * Math.cos(a0), cy + r * Math.sin(a0), z0];
    const p1 = [cx + r * Math.cos(a1), cy + r * Math.sin(a1), z0];
    const q0 = [cx + r * Math.cos(a0), cy + r * Math.sin(a0), z1];
    const q1 = [cx + r * Math.cos(a1), cy + r * Math.sin(a1), z1];
    pushTri(out, bot, p1, p0); // bottom cap
    pushTri(out, top, q0, q1); // top cap
    pushTri(out, p0, p1, q1); // wall
    pushTri(out, p0, q1, q0);
  }
}

/** A closed cylinder of radius `r` from point `a` to point `b`, wound outward. */
function appendTube(out: number[], a: number[], b: number[], r: number, seg = 16): void {
  const wx = b[0] - a[0], wy = b[1] - a[1], wz = b[2] - a[2];
  const len = Math.hypot(wx, wy, wz);
  if (len < 1e-9) return;
  const w = [wx / len, wy / len, wz / len];
  // u, v, w right-handed, as x, y, z are for the vertical cylinder.
  const helper = Math.abs(w[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
  let u = [helper[1] * w[2] - helper[2] * w[1], helper[2] * w[0] - helper[0] * w[2], helper[0] * w[1] - helper[1] * w[0]];
  const ul = Math.hypot(u[0], u[1], u[2]);
  u = [u[0] / ul, u[1] / ul, u[2] / ul];
  const v = [w[1] * u[2] - w[2] * u[1], w[2] * u[0] - w[0] * u[2], w[0] * u[1] - w[1] * u[0]];
  const ring = (c: number[], t: number) => {
    const ct = Math.cos(t), st = Math.sin(t);
    return [c[0] + r * (ct * u[0] + st * v[0]), c[1] + r * (ct * u[1] + st * v[1]), c[2] + r * (ct * u[2] + st * v[2])];
  };
  for (let i = 0; i < seg; i++) {
    const t0 = (i / seg) * 2 * Math.PI, t1 = ((i + 1) / seg) * 2 * Math.PI;
    const p0 = ring(a, t0), p1 = ring(a, t1), q0 = ring(b, t0), q1 = ring(b, t1);
    pushTri(out, a, p1, p0);
    pushTri(out, b, q0, q1);
    pushTri(out, p0, p1, q1);
    pushTri(out, p0, q1, q0);
  }
}

/**
 * A closed vertical surface of revolution through a monotonic sequence of
 * `{ z, r }` profile stops, with one bottom cap, continuous frustum/cylinder
 * walls, and one top cap — avoiding internal coplanar diaphragms or coaxial
 * overlapping walls when slicing hollow for Lost-PLA burnout.
 */
function appendRevolutionStack(
  out: number[],
  cx: number,
  cy: number,
  stops: Array<{ z: number; r: number }>,
  seg = 24
): void {
  if (stops.length < 2) return;
  const first = stops[0];
  const last = stops[stops.length - 1];
  const bot = [cx, cy, first.z];
  const top = [cx, cy, last.z];
  for (let i = 0; i < seg; i++) {
    const a0 = (i / seg) * 2 * Math.PI;
    const a1 = ((i + 1) / seg) * 2 * Math.PI;
    const c0 = Math.cos(a0), s0 = Math.sin(a0);
    const c1 = Math.cos(a1), s1 = Math.sin(a1);
    pushTri(out, bot, [cx + first.r * c1, cy + first.r * s1, first.z], [cx + first.r * c0, cy + first.r * s0, first.z]);
    for (let k = 0; k + 1 < stops.length; k++) {
      const sA = stops[k], sB = stops[k + 1];
      if (Math.abs(sB.z - sA.z) < 1e-9 && Math.abs(sB.r - sA.r) < 1e-9) continue;
      const p0 = [cx + sA.r * c0, cy + sA.r * s0, sA.z];
      const p1 = [cx + sA.r * c1, cy + sA.r * s1, sA.z];
      const q0 = [cx + sB.r * c0, cy + sB.r * s0, sB.z];
      const q1 = [cx + sB.r * c1, cy + sB.r * s1, sB.z];
      pushTri(out, p0, p1, q1);
      pushTri(out, p0, q1, q0);
    }
    pushTri(out, top, [cx + last.r * c0, cy + last.r * s0, last.z], [cx + last.r * c1, cy + last.r * s1, last.z]);
  }
}

/**
 * A closed solid of revolution about a vertical axis through a profile in the
 * (r, z) half-plane that starts and ends on the axis (r = 0) and runs
 * counter-clockwise (up the outside, back down any bore): unlike
 * appendRevolutionStack, the profile may turn back on itself, so a socket or
 * a spigot is part of the one shell.
 */
export function appendLathe(out: number[], cx: number, cy: number, profile: Array<{ z: number; r: number }>, seg = 24): void {
  for (let i = 0; i < seg; i++) {
    const a0 = (i / seg) * 2 * Math.PI, a1 = ((i + 1) / seg) * 2 * Math.PI;
    const c0 = Math.cos(a0), s0 = Math.sin(a0), c1 = Math.cos(a1), s1 = Math.sin(a1);
    for (let k = 0; k + 1 < profile.length; k++) {
      const sA = profile[k], sB = profile[k + 1];
      if (Math.abs(sB.z - sA.z) < 1e-9 && Math.abs(sB.r - sA.r) < 1e-9) continue;
      const p0 = [cx + sA.r * c0, cy + sA.r * s0, sA.z], p1 = [cx + sA.r * c1, cy + sA.r * s1, sA.z];
      const q0 = [cx + sB.r * c0, cy + sB.r * s0, sB.z], q1 = [cx + sB.r * c1, cy + sB.r * s1, sB.z];
      // On the axis a quad closes to one triangle.
      if (sA.r > 1e-9) pushTri(out, p0, p1, q1);
      if (sB.r > 1e-9) pushTri(out, p0, q1, q0);
    }
  }
}

/** Volume of a monotonic `{ z, r }` stack, as frustums, mm³. */
function stackVolumeMm3(stops: Array<{ z: number; r: number }>): number {
  let v = 0;
  for (let i = 0; i + 1 < stops.length; i++) {
    const lo = stops[i], hi = stops[i + 1];
    v += (Math.PI * (hi.z - lo.z) * (lo.r * lo.r + lo.r * hi.r + hi.r * hi.r)) / 3;
  }
  return v;
}

/** Radius of a monotonic `{ z, r }` stack at height z, read off its walls. */
function stackRadiusAt(stops: Array<{ z: number; r: number }>, z: number): number {
  if (z <= stops[0].z) return stops[0].r;
  for (let i = 0; i + 1 < stops.length; i++) {
    const lo = stops[i], hi = stops[i + 1];
    if (z <= hi.z) return hi.z - lo.z < 1e-9 ? hi.r : lo.r + ((z - lo.z) / (hi.z - lo.z)) * (hi.r - lo.r);
  }
  return stops[stops.length - 1].r;
}

/** Height the stub of a loose pin stands above the runner or neck it rises from, mm. */
const PIN_STUB_RISE_MM = 4;
/** Taper of that stub, narrowing toward the cope so the cope lifts off it, degrees. */
const PIN_STUB_DRAFT_DEG = 3;
/** Depth of the socket a pin's spigot drops into, mm. */
const PIN_SOCKET_DEPTH_MM = 3;
/** Radial clearance between spigot and socket for a printed slip fit, mm. */
const PIN_SOCKET_CLEARANCE_MM = 0.15;
/** Least printed wall left round a socket, mm; thinner and the stub has no socket. */
const PIN_SOCKET_WALL_MM = 1.2;

interface LoosePin {
  name: 'sprue' | 'riser';
  x: number;
  y: number;
  /** The pin standing on its stub, as a lathe profile in rig coordinates. */
  profile: Array<{ z: number; r: number }>;
  heightMm: number;
  maxR: number;
  /** The channel the sand is moulded round, stub and pin as one: what the rig pours round. */
  envelope: Array<{ z: number; r: number }>;
  /** Where the stub's triangles sit in the pattern soup, as [start, end) offsets. */
  stayRange?: [number, number];
}

/**
 * Splits a sand column (downsprue or open riser) at the parting plane into
 * what stays on the pattern and a pin printed loose. The pattern keeps the
 * column below the plane and a short stub above it, rising PIN_STUB_RISE_MM
 * clear of the channel it feeds and narrowing upward, so the cope lifts off it
 * (a stub widening upward holds sand as the cope comes away). The stub's top
 * is the column's own radius there, so the pin goes on with the same bore and
 * the choke is not narrowed. A socket in the stub takes a spigot on the pin
 * foot; both are cut into the lathe profiles, so nothing blended afterwards
 * can close the socket up. Returns null when the column is too short above
 * the channel for a pin, in which case it stays fused.
 */
export function splitLooseColumn(
  name: LoosePin['name'],
  x: number,
  y: number,
  stops: Array<{ z: number; r: number }>,
  partingZ: number,
  channelTopZ: number,
): { stay: Array<{ z: number; r: number }>; envelope: Array<{ z: number; r: number }>; pin: LoosePin } | null {
  const top = stops[stops.length - 1].z;
  const baseZ = Math.max(stops[0].z, partingZ);
  const stubTop = Math.max(baseZ, channelTopZ) + PIN_STUB_RISE_MM;
  if (stubTop > top - 2 * PIN_STUB_RISE_MM) return null;
  const rTop = stackRadiusAt(stops, stubTop);
  const rBase = Math.max(stackRadiusAt(stops, baseZ), rTop + (stubTop - baseZ) * Math.tan((PIN_STUB_DRAFT_DEG * Math.PI) / 180));
  const below = stops.filter((s) => s.z < baseZ - 1e-9);
  const above = stops.filter((s) => s.z > stubTop + 1e-9);
  const spigotR = Math.min(4, Math.max(1.5, rTop * 0.45));
  const socketR = spigotR + PIN_SOCKET_CLEARANCE_MM;
  const socketDepth = Math.min(PIN_SOCKET_DEPTH_MM, stubTop - Math.max(baseZ, channelTopZ) - 1);
  const socket = rTop - socketR >= PIN_SOCKET_WALL_MM && socketDepth >= 1;
  const lower = [...below, ...(below.length ? [{ z: baseZ, r: stackRadiusAt(stops, baseZ) }] : [])];
  const stay = [
    { z: (lower[0] ?? { z: baseZ }).z, r: 0 },
    ...lower,
    { z: baseZ, r: rBase },
    { z: stubTop, r: rTop },
    ...(socket ? [{ z: stubTop, r: socketR }, { z: stubTop - socketDepth, r: socketR }, { z: stubTop - socketDepth, r: 0 }] : [{ z: stubTop, r: 0 }]),
  ];
  const spigotLen = socket ? socketDepth - 0.3 : 0;
  const pinProfile = [
    ...(socket
      ? [{ z: stubTop - spigotLen, r: 0 }, { z: stubTop - spigotLen, r: spigotR }, { z: stubTop, r: spigotR }]
      : [{ z: stubTop, r: 0 }]),
    { z: stubTop, r: rTop },
    ...above,
    { z: top, r: 0 },
  ];
  return {
    stay,
    // What the sand is moulded round, for the metal it holds: no socket, no spigot.
    envelope: [...lower, { z: baseZ, r: rBase }, { z: stubTop, r: rTop }, ...above],
    pin: {
      name, x, y, profile: pinProfile, heightMm: top - (stubTop - spigotLen), maxR: Math.max(rTop, ...above.map((s) => s.r)),
      envelope: [...lower, { z: baseZ, r: rBase }, { z: stubTop, r: rTop }, ...above],
    },
  };
}

/** A pin upside down on Z = 0 at (x, y): its wide top on the bed, its spigot up. */
function appendPinOnBed(out: number[], pin: LoosePin, x: number, y: number): void {
  const top = pin.profile[pin.profile.length - 1].z;
  // Mirrored in Z, and walked backwards so it still runs counter-clockwise.
  appendLathe(out, x, y, pin.profile.map((s) => ({ z: top - s.z, r: s.r })).reverse(), 32);
}

/** A rectangular beam of width `w` running from (ax, ay) to (bx, by), between two heights. */
function appendBeam(out: number[], ax: number, ay: number, bx: number, by: number, w: number, z0: number, z1: number): void {
  const dx = bx - ax, dy = by - ay;
  const len = Math.hypot(dx, dy);
  if (len < 1e-9) return;
  const nx = (-dy / len) * (w / 2), ny = (dx / len) * (w / 2);
  const p = [
    [ax + nx, ay + ny, z0], [bx + nx, by + ny, z0], [bx - nx, by - ny, z0], [ax - nx, ay - ny, z0],
    [ax + nx, ay + ny, z1], [bx + nx, by + ny, z1], [bx - nx, by - ny, z1], [ax - nx, ay - ny, z1],
  ];
  const face = (a: number, b: number, c: number, d: number) => {
    pushTri(out, p[a], p[b], p[c]);
    pushTri(out, p[a], p[c], p[d]);
  };
  face(0, 1, 2, 3); face(4, 7, 6, 5);
  face(0, 4, 5, 1); face(2, 6, 7, 3);
  face(1, 5, 6, 2); face(3, 7, 4, 0);
}

/**
 * The body in the scene that freezes last, and where it sits in plan.
 *
 * Feeding is a question of *modulus* — volume over cooling surface — not of
 * volume, and not of how far out something reaches. A slender post can hold
 * several times the metal of a ball and still freeze first, because it has the
 * surface to lose it through; the ball is what pulls a sink as it solidifies,
 * and the ball is therefore where a feeder belongs. Picking the extreme corner
 * of the bounding box instead put the rig wherever the part happened to reach
 * furthest, which is nothing to do with what needs feeding.
 *
 * Bodies come from the scene's own solids, which are closed primitives, so
 * volume and area per body are both exact. The plan centroid is area-weighted
 * over the body's triangles — good enough to aim a sprue at, and it does not
 * care whether the body is convex.
 */
function heaviestSection(part: Float64Array, solidIds: number[]): { x: number; y: number; modulusMm: number; baseZ: number; topZ: number } | null {
  const vol = new Map<number, number>();
  const area = new Map<number, number>();
  const wx = new Map<number, number>();
  const wy = new Map<number, number>();
  const lo = new Map<number, number>();
  const hi = new Map<number, number>();
  const add = (m: Map<number, number>, id: number, v: number) => m.set(id, (m.get(id) ?? 0) + v);
  for (let i = 0, t = 0; i < part.length; i += 9, t++) {
    const id = solidIds[t] ?? 0;
    const ax = part[i], ay = part[i + 1], az = part[i + 2];
    const bx = part[i + 3], by = part[i + 4], bz = part[i + 5];
    const cx = part[i + 6], cy = part[i + 7], cz = part[i + 8];
    add(vol, id, (ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx)) / 6);
    const ux = bx - ax, uy = by - ay, uz = bz - az;
    const vx = cx - ax, vy = cy - ay, vz = cz - az;
    const a = Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2;
    add(area, id, a);
    add(wx, id, (a * (ax + bx + cx)) / 3);
    add(wy, id, (a * (ay + by + cy)) / 3);
    lo.set(id, Math.min(lo.get(id) ?? Infinity, az, bz, cz));
    hi.set(id, Math.max(hi.get(id) ?? -Infinity, az, bz, cz));
  }
  let best: { x: number; y: number; modulusMm: number; baseZ: number; topZ: number } | null = null;
  for (const [id, a] of area) {
    const v = Math.abs(vol.get(id) ?? 0);
    if (v <= 0 || a <= 0) continue;
    const m = v / a;
    if (!best || m > best.modulusMm) {
      best = { x: (wx.get(id) ?? 0) / a, y: (wy.get(id) ?? 0) / a, modulusMm: m, baseZ: lo.get(id) ?? 0, topZ: hi.get(id) ?? 0 };
    }
  }
  return best;
}

/** Writes a triangle soup (9 numbers per tri) as a binary STL. */
function trisToBinaryStl(tris: number[]): Uint8Array {
  const count = Math.floor(tris.length / 9);
  const buf = new ArrayBuffer(84 + count * 50);
  const view = new DataView(buf);
  view.setUint32(80, count, true);
  let o = 84;
  for (let t = 0; t < count; t++) {
    const i = t * 9;
    const ax = tris[i], ay = tris[i + 1], az = tris[i + 2];
    const bx = tris[i + 3], by = tris[i + 4], bz = tris[i + 5];
    const cx = tris[i + 6], cy = tris[i + 7], cz = tris[i + 8];
    // Face normal from the winding.
    const ux = bx - ax, uy = by - ay, uz = bz - az;
    const vx = cx - ax, vy = cy - ay, vz = cz - az;
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz) || 1;
    nx /= len; ny /= len; nz /= len;
    view.setFloat32(o, nx, true); view.setFloat32(o + 4, ny, true); view.setFloat32(o + 8, nz, true);
    view.setFloat32(o + 12, ax, true); view.setFloat32(o + 16, ay, true); view.setFloat32(o + 20, az, true);
    view.setFloat32(o + 24, bx, true); view.setFloat32(o + 28, by, true); view.setFloat32(o + 32, bz, true);
    view.setFloat32(o + 36, cx, true); view.setFloat32(o + 40, cy, true); view.setFloat32(o + 44, cz, true);
    view.setUint16(o + 48, 0, true);
    o += 50;
  }
  return new Uint8Array(buf);
}

/**
 * Turns a scene into a casting pattern, ready to print — rammable in sand
 * or investable for burnout, depending on `method`.
 */
export function generateCastPattern(scene: SceneGraph, userOptions?: Partial<CastOptions>): CastResult {
  const opts: CastOptions = { ...DEFAULT_CAST_OPTIONS, ...userOptions };
  const baseMetal = castMetal(opts.metalId);
  const metal = opts.shrinkPercent !== undefined && opts.shrinkPercent >= 0
    ? { ...baseMetal, shrinkPercent: opts.shrinkPercent }
    : baseMetal;
  const pullDirection: CardinalPullDirection = opts.pullDirection ?? '+z';
  // Draft the model already carries, or what this pattern is given.
  // Prepare for Casting always drafts along +Z, so ignore it when pulling along another axis.
  const bakedDraft = pullDirection === '+z' ? (scene.castPrep?.draftDeg ?? 0) : 0;
  const patternDraft = bakedDraft > 0 ? 0 : Math.max(0, Math.min(10, opts.draftDeg || 0));
  const lostPla = opts.method === 'lost-pla';
  const methodLabel = CAST_METHODS.find((m) => m.id === opts.method)?.label ?? CAST_METHODS[0].label;
  const warnings: string[] = [];
  if (pullDirection !== '+z' && (scene.castPrep?.draftDeg ?? 0) > 0) {
    warnings.push(
      `Prepare for Casting drafted along +Z, which does not match pull_direction='${pullDirection}'; switch cast prep off or pull along '+z'.`,
    );
  }

  const fail = (error: string): CastResult => ({
    success: false,
    error,
    warnings,
    patternStl: new Uint8Array(84),
    summary: {
      method: opts.method,
      methodLabel,
      metalLabel: metal.label,
      shrinkPercent: metal.shrinkPercent,
      patternSizeMm: { x: 0, y: 0, z: 0 },
      partSizeMm: { x: 0, y: 0, z: 0 },
      partVolumeMm3: 0,
      castWeightG: 0,
      pourWeightG: 0,
      gatingVolumeMm3: 0,
      sprueDiaMm: 0,
      sprueHeightMm: 0,
      copeDragHeightMm: 0,
      riserDiaMm: 0,
      gateAtMm: { x: 0, y: 0 },
      ventsMm: [],
      unventedPockets: 0,
      partingFromBaseMm: 0,
      partingWorldZ: 0,
      draftDeg: bakedDraft || patternDraft,
      edgesMm: scene.castPrep?.edges ?? null,
      pourC: metal.pourC,
      undrawablePercent: 0,
      flaskDiaMm: 0,
      flaskHeightMm: 0,
      investmentPowderG: 0,
      investmentWaterG: 0,
      patternPlasticG: 0,
    },
  });

  const collected = collectSceneTriangles(scene);
  const { tris: rawSceneTris, skipped, warnings: sceneWarnings } = collected;
  const sceneTris = pullDirection === '+z' ? rawSceneTris : rotateTrisToPullZ(rawSceneTris, pullDirection);
  let solidIds = collected.solidIds;
  warnings.push(...sceneWarnings);
  if (skipped.length > 0) warnings.push(`Skipped (no solid volume to cast): ${skipped.join(', ')}.`);
  if (sceneTris.length === 0) return fail('No solid geometry found in the scene to cast.');

  if (lostPla) {
    const ignoredSand: string[] = [];
    if (opts.riserDiaMm > 0) ignoredSand.push('riser_dia_mm');
    if (opts.riserAtMm) ignoredSand.push('riser_at_mm');
    if (opts.partingFromBaseMm !== 'auto' && opts.partingFromBaseMm > 0) ignoredSand.push('parting_from_base_mm');
    if (opts.riserType) ignoredSand.push('riser_type');
    if (opts.splitPattern) ignoredSand.push('split_pattern');
    if (opts.pouringCup) ignoredSand.push('pouring_cup');
    if (opts.sandPins) ignoredSand.push('sand_pins');
    if (ignoredSand.length > 0) {
      warnings.push(`Ignored sand-only option(s) for lost-PLA: ${ignoredSand.join(', ')}.`);
    }
  }

  // Scene units are metres; the part sits at its own place in the world, so it
  // is dropped to a base of Z = 0 and centred in X and Y for the pattern.
  let mnX = Infinity, mnY = Infinity, mnZ = Infinity;
  let mxX = -Infinity, mxY = -Infinity, mxZ = -Infinity;
  for (let i = 0; i < sceneTris.length; i += 3) {
    const x = sceneTris[i] * 1000, y = sceneTris[i + 1] * 1000, z = sceneTris[i + 2] * 1000;
    if (x < mnX) mnX = x; if (x > mxX) mxX = x;
    if (y < mnY) mnY = y; if (y > mxY) mxY = y;
    if (z < mnZ) mnZ = z; if (z > mxZ) mxZ = z;
  }
  const partW = mxX - mnX, partD = mxY - mnY, partH = mxZ - mnZ;
  if (partW <= 1e-6 || partD <= 1e-6 || partH <= 1e-6) {
    return fail('The scene has no volume, so there is no pattern to make.');
  }

  const cx = (mnX + mxX) / 2, cy = (mnY + mxY) / 2;
  // Part triangles in mm, based at Z = 0 and centred in plan.
  let part: Float64Array = new Float64Array(sceneTris.length);
  for (let i = 0; i < sceneTris.length; i += 3) {
    part[i] = sceneTris[i] * 1000 - cx;
    part[i + 1] = sceneTris[i + 1] * 1000 - cy;
    part[i + 2] = sceneTris[i + 2] * 1000 - mnZ;
  }

  let partVolumeMm3 = triSoupVolume(part, solidIds);
  let castWeightG = (partVolumeMm3 / 1000) * metal.densityGcm3;

  // --- Draw check: will the pattern pull out of the sand? -------------------
  // The parting plane splits the mould in two: everything above it comes away
  // upward with the cope, everything below it downward with the drag. So a
  // column of material is trapped if it starts above the plane on nothing (the
  // cope would have to lift sand out from under it), if it ends below the plane
  // under nothing (the same problem mirrored, pulled downward), or if a void
  // inside the column separates its material from the plane, which no pull
  // frees. Measured the same way the mill measures what it cannot reach:
  // columns from above.
  //
  // What is counted is MATERIAL, not the air the material sits over. That
  // distinction is the whole bug this had: charging each column the height of
  // the gap beneath it, or the size of the void inside it, measures empty space
  // — and empty space is unbounded relative to the part. A scene of separate
  // bodies with half a metre of air between them (a pendulum: stand, arms,
  // bobs) reported 714% undrawable, because the air under the bobs is seven
  // times the metal in the whole scene. A column can now only ever be charged
  // the material it actually contains, so the total cannot outgrow the part.
  const bounds2d = { minX: mnX - cx - 1, minY: mnY - cy - 1, maxX: mxX - cx + 1, maxY: mxY - cy + 1 };
  const span = Math.max(partW, partD);
  let res = Math.max(0.5, span / 200);
  let cols = Math.ceil((bounds2d.maxX - bounds2d.minX) / res) + 1;
  let rows = Math.ceil((bounds2d.maxY - bounds2d.minY) / res) + 1;
  if (cols * rows > MAX_ANALYSIS_CELLS) {
    const shrink = Math.sqrt((cols * rows) / MAX_ANALYSIS_CELLS);
    res *= shrink;
    cols = Math.ceil((bounds2d.maxX - bounds2d.minX) / res) + 1;
    rows = Math.ceil((bounds2d.maxY - bounds2d.minY) / res) + 1;
  }
  const { top, bottom, thickness, hit } = sampleColumns(part, bounds2d, cols, rows);
  const cellArea = ((bounds2d.maxX - bounds2d.minX) / (cols - 1)) * ((bounds2d.maxY - bounds2d.minY) / (rows - 1));
  // The same columns also give the part's volume as this analysis sees it, and
  // that is the right denominator for the share: a grid fine enough to resolve a
  // 50 mm bracket still smears a 4 mm capsule across whole cells, so dividing a
  // column-measured numerator by the exact mesh volume can put the ratio over
  // one on thin work. Numerator and denominator measured the same way cannot.
  let columnVolumeMm3 = 0;
  for (let k = 0; k < hit.length; k++) if (hit[k]) columnVolumeMm3 += thickness[k] * cellArea;
  const drawBasisMm3 = columnVolumeMm3 > 1e-9 ? columnVolumeMm3 : partVolumeMm3;

  // The columns are stored as 32-bit floats, a few millionths of a millimetre
  // apart at a 60 mm ball's height: compared exactly, a solid ball's columns
  // read as holding a void, and 12% of it as undrawable. A gap or a step
  // under a hundredth of a millimetre is neither.
  const COLUMN_TOL_MM = 0.01;
  const label = new Int32Array(hit.length);
  const stack: number[] = [];

  /**
   * Material that will not draw with a parting plane `p` mm above the base, mm³.
   *
   * A column whose metal is all above the plane has the lower half's sand
   * under it, which is only trapped if that sand is also open to the upper
   * half's round the side: under a mushroom's cap, yes; inside a bowl parted
   * at its rim, no — the bowl's own wall closes it off, and the sand inside
   * is a green-sand core the pattern lifts off. Counted as trapped, a dome
   * read 96% undrawable. So each run of such columns is trapped only if it
   * reaches a column with no part in it; mirrored for metal all below.
   */
  const trappedAt = (p: number): number => {
    let trapped = 0;
    label.fill(0);
    // 1 = above the plane, 2 = below it; a run sealed by columns that cross the plane is a core.
    const side = (k: number): number => (!hit[k] || thickness[k] <= 0 ? 0 : bottom[k] > p + COLUMN_TOL_MM ? 1 : top[k] < p - COLUMN_TOL_MM ? 2 : 0);
    const sealed = new Map<number, boolean>();
    let next = 1;
    for (let k0 = 0; k0 < hit.length; k0++) {
      const s0 = side(k0);
      if (!s0 || label[k0]) continue;
      const id = next++;
      let closed = true;
      label[k0] = id;
      stack.push(k0);
      while (stack.length) {
        const k = stack.pop()!;
        const r = Math.floor(k / cols), c = k % cols;
        for (const [rr, cc] of [[r - 1, c], [r + 1, c], [r, c - 1], [r, c + 1]]) {
          if (rr < 0 || cc < 0 || rr >= rows || cc >= cols) { closed = false; continue; }
          const n = rr * cols + cc;
          if (!hit[n]) { closed = false; continue; }
          // A grazed column (one face hit, no metal) is passed through, whichever side it is.
          const sn: number = thickness[n] <= 0 ? s0 : side(n);
          if (sn === s0) {
            if (!label[n]) { label[n] = id; stack.push(n); }
          } else if (sn !== 0) closed = false;
        }
      }
      sealed.set(id, closed);
    }
    for (let k = 0; k < hit.length; k++) {
      if (!hit[k]) continue;
      const mat = thickness[k];
      if (mat <= 0) continue;
      if (label[k]) {
        // Every millimetre of metal in this column is on the wrong side of the
        // plane with sand under (or over) it that belongs to the other half:
        // all of it is re-entrant to whichever half would have to pull it.
        if (!sealed.get(label[k])) trapped += mat * cellArea;
      } else if (top[k] - bottom[k] - mat > COLUMN_TOL_MM) {
        // The plane passes through the column, but so does a void, so the metal
        // comes in two or more spans and only the one touching the plane draws.
        // The column sampler hands back totals rather than the spans themselves,
        // so which share that is cannot be known from here; half is the honest
        // middle of it, and the warning it triggers is the point rather than the
        // exact figure.
        trapped += mat * 0.5 * cellArea;
      }
    }
    return trapped;
  };

  // 'auto' used to mean "at the base", which is only right for a flat-backed
  // part. Anything mirror-symmetric about its own mid-height — a ring band, a
  // lens, a barrel — has its whole lower half re-entrant to an upward pull from
  // the base, and reads as several percent undrawable when in fact it parts
  // perfectly at mid-height. So try a handful of heights and keep the best.
  // Thirteen levels is plenty: the trapped-volume curve is piecewise linear in
  // the plane height, so the minimum sits at or very near one of them, and the
  // scan costs one pass over an already-sampled grid.
  const findAutoParting = (): number => {
    let best = 0;
    let bestTrapped = trappedAt(0);
    // Only move off the base for a real improvement: a flat-backed pattern is
    // the easiest thing to ram and to print, so it wins every near-tie.
    const worthMoving = Math.max(1e-9, drawBasisMm3 * 1e-6);
    for (let i = 1; i <= 12; i++) {
      const p = (partH * i) / 12;
      const t = trappedAt(p);
      if (t < bestTrapped - worthMoving) {
        bestTrapped = t;
        best = p;
      }
    }
    return best;
  };

  let parting: number;
  const preppedDraft = pullDirection === '+z' && scene.castPrep && scene.castPrep.draftDeg > 0 ? scene.castPrep : null;
  if (preppedDraft) {
    // The walls were tapered away from one plane; parting anywhere else puts
    // the drafted walls the wrong way round on one side of it.
    parting = Math.min(partH, Math.max(0, preppedDraft.partingZ * 1000 - mnZ));
    if (!lostPla) {
      if (opts.partingFromBaseMm === 'auto') {
        const autoParting = findAutoParting();
        if (Math.abs(autoParting - parting) > 0.05) {
          warnings.push(
            `Parting plane kept at ${parting.toFixed(1)} mm (draft was prepared there, not auto ${autoParting.toFixed(1)} mm).`,
          );
        }
      } else if (Math.abs(opts.partingFromBaseMm - parting) > 0.05) {
        warnings.push(
          `Parting plane kept at ${parting.toFixed(1)} mm (draft was prepared there, not ${opts.partingFromBaseMm} mm).`,
        );
      }
    }
  } else if (opts.partingFromBaseMm === 'auto') {
    parting = findAutoParting();
  } else if (opts.partingFromBaseMm > partH) {
    parting = partH;
    warnings.push(
      `Parting plane ${opts.partingFromBaseMm.toFixed(1)} mm exceeds part height (${partH.toFixed(1)} mm); clamped to ${partH.toFixed(1)} mm.`,
    );
  } else {
    parting = Math.max(0, opts.partingFromBaseMm);
  }
  const trapped = trappedAt(parting);
  // Clamped as a backstop, not as the fix. A share of a part cannot be negative
  // or above everything there is, so if some future sampling quirk says it is,
  // the user should see a saturated 100% rather than a number that tells them
  // the analysis is broken.
  const undrawablePercent =
    drawBasisMm3 > 0 ? Math.min(100, Math.max(0, (100 * trapped) / drawBasisMm3)) : 0;
  if (undrawablePercent > 1 && !lostPla) {
    warnings.push(
      `~${undrawablePercent.toFixed(0)}% of the part overhangs the pull direction` +
        (preppedDraft
          ? ` despite ${preppedDraft.draftDeg}° draft. Remove undercuts or switch to Lost PLA.`
          : patternDraft > 0
            ? ` despite ${patternDraft}° draft. Move the parting plane, remove undercuts, or switch to Lost PLA.`
            : `. Add draft, move the parting plane, or switch to Lost PLA.`)
    );
  }

  // --- Draft on the pattern alone --------------------------------------------
  // Each solid leans from the parting plane, its far faces kept and its walls
  // grown toward the plane, as Prepare for Casting does it in the model. The
  // casting is the drafted shape, so its volume is measured again.
  let draftPartW = partW, draftPartD = partD, draftPartH = partH;
  if (patternDraft > 0) {
    const draftMode = opts.draftMode ?? 'add';
    const drafted = draftSolids(part, solidIds, { deg: patternDraft, mode: draftMode, partingZ: lostPla ? 0 : parting });
    part = drafted.part;
    solidIds = drafted.solidIds;
    partVolumeMm3 = triSoupVolume(part, solidIds);
    castWeightG = (partVolumeMm3 / 1000) * metal.densityGcm3;
    let dMnX = Infinity, dMxX = -Infinity, dMnY = Infinity, dMxY = -Infinity, dMnZ = Infinity, dMxZ = -Infinity;
    for (let i = 0; i < part.length; i += 3) {
      const x = part[i], y = part[i + 1], z = part[i + 2];
      if (x < dMnX) dMnX = x; if (x > dMxX) dMxX = x;
      if (y < dMnY) dMnY = y; if (y > dMxY) dMxY = y;
      if (z < dMnZ) dMnZ = z; if (z > dMxZ) dMxZ = z;
    }
    if (dMxX > dMnX && dMxY > dMnY && dMxZ > dMnZ) {
      draftPartW = dMxX - dMnX;
      draftPartD = dMxY - dMnY;
      draftPartH = dMxZ - dMnZ;
    }
  }

  // --- Shrink the pattern up so the casting comes out to size ----------------
  const grow = 1 + metal.shrinkPercent / 100;
  const pat: number[] = [];
  for (let i = 0; i < part.length; i += 9) {
    for (let v = 0; v < 9; v += 3) {
      pat.push(part[i + v] * grow, part[i + v + 1] * grow, part[i + v + 2] * grow);
    }
  }
  const gPartW = draftPartW * grow, gPartD = draftPartD * grow, gPartH = draftPartH * grow;

  // --- Gating ----------------------------------------------------------------
  // Simple and honest: a downsprue beside the part, a runner along the parting
  // plane into a gate on the part, and a riser on top. A starting rig to adjust,
  // not a solved feed system — but sized from this casting rather than from a
  // table written for a foundry pouring twenty-kilo sand jobs. The old rules
  // had an 8 mm floor on the sprue and a 10 mm floor on the riser, which on a
  // five-gram ring meant more metal in the gating than in three castings, and
  // an 8 mm scar on a 5 mm band.

  // The plane in pattern coordinates: `parting` is measured on the part, and
  // everything printed has been grown away from it by the shrink allowance.
  const partingZ = parting * grow;
  // The head the metal falls through: in sand with a Cope + Drag height set,
  // the top of the cope sits half that total height above the parting plane
  // (e.g. 50 mm cope + 50 mm drag = 100 mm total), so the printed sprue reaches
  // flush with the top of the cope for striking off. When 0 (or Lost PLA),
  // sized from the part height (`max(gPartH, 20) + 15`).
  const halfFlaskMm = !lostPla && opts.copeDragHeightMm > 0 ? opts.copeDragHeightMm / 2 : 0;
  const autoSprueTop = Math.max(gPartH, 20) + 15;
  const sprueTop = halfFlaskMm > 0 ? partingZ + halfFlaskMm : autoSprueTop;
  if (halfFlaskMm > 0) {
    const partAboveParting = gPartH - partingZ;
    const minSandCoverMm = 10;
    if (partingZ > halfFlaskMm - minSandCoverMm) {
      warnings.push(
        `Drag depth (${Math.round(halfFlaskMm)} mm) leaves ${Math.max(0, Math.round(halfFlaskMm - partingZ))} mm of sand under the ${Math.round(partingZ)} mm lower section; use a deeper flask (${Math.ceil((partingZ + minSandCoverMm) * 2)} mm+ Cope + Drag) or lower the parting plane.`
      );
    }
    if (partAboveParting > halfFlaskMm - minSandCoverMm) {
      warnings.push(
        `Cope height (${Math.round(halfFlaskMm)} mm) leaves ${Math.max(0, Math.round(halfFlaskMm - partAboveParting))} mm of sand over the ${Math.round(partAboveParting)} mm upper section; use a taller flask (${Math.ceil((partAboveParting + minSandCoverMm) * 2)} mm+ Cope + Drag) or raise the parting plane.`
      );
    }
  }

  // Sprue choke, from the fill rate rather than a floor. Continuity at the
  // choke: mass / (density · time) = area · velocity, with the velocity from
  // Torricelli under the pouring head and a discharge coefficient of 0.7 for a
  // printed, near-parallel channel. Fill time follows the usual t = k·√m shape,
  // calibrated so a kilo of aluminium fills in about six seconds — the middle
  // of hobby practice — and floored at a third of a second, below which nobody
  // can pour accurately anyway. The metal through the choke is the casting plus
  // whatever the feeders hold, hence the 1.3.
  const chokeMassG = Math.max(castWeightG, 1e-6) * 1.3;
  const fillTimeS = Math.min(15, Math.max(0.35, 0.19 * Math.sqrt(chokeMassG)));
  const velocityMmS = Math.sqrt(2 * 9810 * sprueTop);
  const chokeAreaMm2 = chokeMassG / ((metal.densityGcm3 / 1000) * 0.7 * fillTimeS * velocityMmS);
  // Two sanity rails on that number. Below about 2.5 mm a channel in sand or
  // plaster freezes before it has filled and is fragile in the printed pattern,
  // so that is the floor. At the top, 25 mm as before, and never wider than the
  // section the casting itself offers the metal — volume over the longest plan
  // dimension is a fair stand-in for that feed cross-section — because a sprue
  // fatter than the part it feeds is just a scar to saw off.
  const feedSectionMm2 = partVolumeMm3 / Math.max(partW, partD, 1e-6);
  const pourDia = Math.max(
    2.5,
    Math.min(25, Math.sqrt((4 * feedSectionMm2 * 1.5) / Math.PI), Math.sqrt((4 * chokeAreaMm2) / Math.PI))
  );
  // The section that freezes last, by modulus: the riser goes by it in sand, the sprue lands on it in burnout.
  const heavy = heaviestSection(part, solidIds);
  // In burnout the sprue is also the only way the cup's metal reaches the
  // casting as it shrinks, so it must still be liquid when the heaviest section
  // freezes: a round bar's modulus is a quarter of its diameter, and a feed
  // path wants 1.1 times the section's. Sized for the pour alone, a 990 g bronze
  // ball got a ⌀5.7 mm sprue that froze long before the ball and left it porous.
  const feedDia = lostPla && heavy ? 4 * 1.1 * heavy.modulusMm : 0;
  let sprueDia = opts.sprueDiaMm > 0 ? opts.sprueDiaMm : Math.max(pourDia, Math.min(MAX_BURNOUT_SPRUE_MM, feedDia));
  if (lostPla && opts.addGating && opts.sprueDiaMm <= 0 && feedDia > MAX_BURNOUT_SPRUE_MM + 0.5) {
    warnings.push(
      `The sprue is ⌀${MAX_BURNOUT_SPRUE_MM} mm, short of the ⌀${feedDia.toFixed(0)} mm the heaviest section needs to stay fed as it freezes; ` +
        'expect shrinkage porosity in its middle.',
    );
  }

  // Riser, by Chvorinov rather than by plan size. A feeder has to still be
  // liquid when the casting has frozen, so its modulus (volume over cooling
  // surface) must beat the casting's by the usual 20% margin.
  //
  // Its height comes from its own diameter, not from the part's. Tying it to
  // the height of the bounding box is what made a riser on a tall, skeletal
  // scene — a pendulum, a bracket on a post — into a 30 mm column six hundred
  // millimetres tall holding more aluminium than the casting it was feeding.
  // The top of a column that tall has frozen long before the metal at its base
  // is needed, so all that extra height feeds nothing; the standard proportion
  // is H = 1.5 D, and at that proportion a side riser fed from its base has
  // modulus 0.214 D, so the modulus condition is simply D ≥ 4.67 × the modulus
  // required. The riser must also hold the shrinkage it is there to feed —
  // about the metal's contraction, at the ~14% yield a plain cylindrical riser
  // manages — which at the same proportion is a cube root. The bigger wins.
  const partAreaMm2 = triSoupArea(part);
  const castModulusMm = partAreaMm2 > 0 ? partVolumeMm3 / partAreaMm2 : 0;
  const reqModulusMm = castModulusMm * 1.2;
  const modulusDia = reqModulusMm / 0.2143;
  const feedVolMm3 = (partVolumeMm3 * metal.shrinkPercent) / 100 / 0.14;
  const volumeDia = Math.cbrt(feedVolMm3 / (0.375 * Math.PI));
  const autoRiserDia = Math.min(MAX_FEEDER_DIA_MM, Math.max(modulusDia, volumeDia));
  // And the part may simply not want a riser. A casting whose modulus is under
  // a millimetre — a plate thinner than about 2 mm, a jewellery band — freezes
  // in a second or two and is fed perfectly well back through its own gate and
  // sprue; likewise a riser that works out under 5 mm across holds no useful
  // reserve and would freeze first, doing nothing but adding a stub to cut off.
  // An explicitly requested diameter is always honoured.
  // A riser standing off to one side is a sand thing: it needs a flask with
  // room beside the pattern and sand that will hold a second tall column. In
  // burnout the pouring cup is the feeder — it sits directly over the sprue,
  // full of metal, and stays liquid longest — so the riser is simply not part
  // of that rig, and asking for one is quietly ignored rather than printed.
  const riserWanted =
    !lostPla &&
    opts.addRiser &&
    (opts.riserDiaMm > 0 || (castModulusMm >= 1.0 && autoRiserDia >= 5 && Number.isFinite(autoRiserDia)));
  const riserDia = opts.riserDiaMm > 0 ? opts.riserDiaMm : autoRiserDia;
  if (opts.addRiser && !riserWanted && !lostPla) {
    warnings.push(
      `Riser omitted (casting modulus ${castModulusMm.toFixed(2)} mm is thin enough to feed through the gate).`
    );
  }

  // Runner and gate scale with the choke, not with a fixed 6 mm. An
  // unpressurised rig wants the runner a little roomier than the choke so the
  // metal slows and any dross rises; 1.5x the choke area, square section, is the
  // conventional starting point, with 2 mm as the thinnest thing worth printing.
  const runnerH = Math.max(2, Math.sqrt(1.5 * (Math.PI * sprueDia * sprueDia) / 4));
  // The sprue stands off the part by about its own diameter — far enough that
  // the sand between them holds, close enough that a small part is not fed down
  // a long cold runner.
  const gap = Math.max(3, Math.min(8, sprueDia));

  // Where the rig goes, in plan. Two rules, in part coordinates and grown at
  // the end, both of them about the metal rather than about the bounding box:
  //
  //   - The riser goes as close as it can get to the section that freezes last,
  //     because that is the section that pulls a sink. Not the biggest body —
  //     modulus, so a 20 mm ball beats a 20 mm post that holds four times the
  //     metal — and not the furthest-out corner of the box, which is what this
  //     used to use and is simply unrelated to feeding.
  //   - The gate goes at the far end of the casting from the riser, so the
  //     metal runs the length of the mould towards the feeder and arrives at it
  //     last and hottest.
  //
  // Both have to sit where the parting plane actually cuts metal, because a
  // runner is a channel rammed along that plane and a gate has to open into a
  // cavity that exists there. That is what the old rule got wrong in the other
  // direction: at half the pattern's width, on a sparse scene, there is nothing
  // to gate into but air, and the rig came out as a sprue to nothing.
  const colX = (i: number) => bounds2d.minX + (i * (bounds2d.maxX - bounds2d.minX)) / (cols - 1);
  const colY = (j: number) => bounds2d.minY + (j * (bounds2d.maxY - bounds2d.minY)) / (rows - 1);

  /** Columns the parting plane passes through material in, as plan points. */
  const onPlane: { x: number; y: number }[] = [];
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < cols; i++) {
      const k = j * cols + i;
      if (!hit[k] || thickness[k] <= 0) continue;
      if (bottom[k] > parting + 1e-6 || top[k] < parting - 1e-6) continue;
      onPlane.push({ x: colX(i), y: colY(j) });
    }
  }
  const dist2 = (a: { x: number; y: number }, b: { x: number; y: number }) => (a.x - b.x) ** 2 + (a.y - b.y) ** 2;
  const askedSprue = opts.sprueAtMm && opts.sprueAtMm.every(Number.isFinite)
    ? { x: opts.sprueAtMm[0] - cx, y: opts.sprueAtMm[1] - cy }
    : null;
  const askedRiser = opts.riserAtMm && opts.riserAtMm.every(Number.isFinite)
    ? { x: opts.riserAtMm[0] - cx, y: opts.riserAtMm[1] - cy }
    : null;
  let riserPt = { x: -partW / 2, y: 0 };
  let gatePt = { x: partW / 2, y: 0 };
  let sprueAwayX = 1, sprueAwayY = 0;
  let riserAwayX = -1, riserAwayY = 0;
  if (onPlane.length > 0) {
    const mid = onPlane.reduce((a, p) => ({ x: a.x + p.x / onPlane.length, y: a.y + p.y / onPlane.length }), { x: 0, y: 0 });
    const pickSide = (asked: { x: number; y: number }, fallbackX: number, fallbackY: number) => {
      const pt = onPlane.reduce((best, p) => (dist2(p, asked) < dist2(best, asked) ? p : best), onPlane[0]);
      const outX = asked.x - pt.x;
      const outY = asked.y - pt.y;
      let dx: number, dy: number;
      if (Math.hypot(outX, outY) > Math.max(res, 1)) {
        dx = outX;
        dy = outY;
      } else {
        dx = pt.x - mid.x;
        dy = pt.y - mid.y;
        if (Math.hypot(dx, dy) < 1e-6) {
          dx = fallbackX;
          dy = fallbackY;
        }
      }
      if (Math.hypot(dx, dy) < 1e-6) { dx = 1; dy = 0; }
      return { pt, dx, dy };
    };

    const aim = heavy ?? { x: 0, y: 0 };
    riserPt = onPlane.reduce((best, p) => (dist2(p, aim) < dist2(best, aim) ? p : best), onPlane[0]);
    const customRiser = !lostPla && riserWanted && askedRiser ? pickSide(askedRiser, -1, 0) : null;
    if (customRiser) {
      riserPt = customRiser.pt;
      riserAwayX = customRiser.dx;
      riserAwayY = customRiser.dy;
    }

    if (askedSprue && !lostPla) {
      // User-chosen gate/sprue side in plan: snap to the nearest metal on the
      // parting plane, and stand the downsprue off in the outward direction.
      const customSprue = pickSide(askedSprue, 1, 0);
      gatePt = customSprue.pt;
      sprueAwayX = customSprue.dx;
      sprueAwayY = customSprue.dy;
      if (!customRiser) {
        riserAwayX = -sprueAwayX;
        riserAwayY = -sprueAwayY;
      }
    } else {
      // The far end, and then the middle of that end. Taking the single furthest
      // point puts the gate on a corner, which is the thinnest, first-frozen
      // scrap of the section it is trying to fill. So the axis is the line from
      // the feeder through the middle of the metal on the plane — the length of
      // the casting, as it were — and the gate is the point furthest along it
      // with the least sideways offset, which is the middle of the far end.
      let axX = mid.x - riserPt.x, axY = mid.y - riserPt.y;
      if (Math.hypot(axX, axY) < 1e-6) {
        // The feeder is already in the middle of it: fall back to the furthest
        // point to fix a direction at all.
        const far0 = onPlane.reduce((best, p) => (dist2(p, riserPt) > dist2(best, riserPt) ? p : best), onPlane[0]);
        axX = far0.x - riserPt.x; axY = far0.y - riserPt.y;
      }
      const axLen0 = Math.hypot(axX, axY) || 1;
      const ax = axX / axLen0, ay = axY / axLen0;
      const along = (p: { x: number; y: number }) => (p.x - riserPt.x) * ax + (p.y - riserPt.y) * ay;
      const lateral = (p: { x: number; y: number }) => Math.abs(-(p.x - riserPt.x) * ay + (p.y - riserPt.y) * ax);
      const reach = onPlane.reduce((m, p) => Math.max(m, along(p)), -Infinity);
      const farEnd = onPlane.filter((p) => along(p) >= reach - Math.max(res, 2));
      gatePt = farEnd.reduce((best, p) => (lateral(p) < lateral(best) ? p : best), farEnd[0]);
      sprueAwayX = gatePt.x - riserPt.x;
      sprueAwayY = gatePt.y - riserPt.y;
      if (Math.hypot(sprueAwayX, sprueAwayY) < 1e-6) { sprueAwayX = 1; sprueAwayY = 0; }
      if (!customRiser) {
        riserAwayX = -sprueAwayX;
        riserAwayY = -sprueAwayY;
      }
    }
  } else if (!lostPla) {
    if (askedSprue && Math.hypot(askedSprue.x, askedSprue.y) > 1e-6) {
      gatePt = { x: 0, y: 0 };
      sprueAwayX = askedSprue.x;
      sprueAwayY = askedSprue.y;
      riserAwayX = -sprueAwayX;
      riserAwayY = -sprueAwayY;
    }
    if (riserWanted && askedRiser && Math.hypot(askedRiser.x, askedRiser.y) > 1e-6) {
      riserPt = { x: 0, y: 0 };
      riserAwayX = askedRiser.x;
      riserAwayY = askedRiser.y;
    }
  }
  // Nothing on the plane at all — a scene of bodies floating clear of it. The
  // box edges stand in, and the draw warning is already saying the louder thing.

  /**
   * Walks out from a point on the metal in a direction until the plan outline
   * is behind it, and then a clearance further. That is where a sprue or a
   * riser can stand: beside the casting, with sand between, rather than merged
   * into the side of it.
   */
  const standOff = (from: { x: number; y: number }, dx: number, dy: number, clearance: number) => {
    const len = Math.hypot(dx, dy) || 1;
    const ux = dx / len, uy = dy / len;
    const step = Math.max(res, 0.5);
    const maxT = Math.hypot(bounds2d.maxX - bounds2d.minX, bounds2d.maxY - bounds2d.minY);
    let exit = 0;
    let edgeTop = parting + runnerH / grow;
    let edgeBot = parting;
    for (let t = 0; t <= maxT; t += step) {
      const x = from.x + ux * t, y = from.y + uy * t;
      const i = Math.round(((x - bounds2d.minX) * (cols - 1)) / (bounds2d.maxX - bounds2d.minX));
      const j = Math.round(((y - bounds2d.minY) * (rows - 1)) / (bounds2d.maxY - bounds2d.minY));
      if (i < 0 || j < 0 || i >= cols || j >= rows) break;
      const k = j * cols + i;
      if (hit[k] && thickness[k] > 0) {
        exit = t;
        edgeTop = top[k];
        edgeBot = bottom[k];
      }
    }
    return {
      stand: { x: from.x + ux * (exit + clearance), y: from.y + uy * (exit + clearance) },
      edge: { x: from.x + ux * exit, y: from.y + uy * exit },
      exit,
      edgeTop,
      edgeBot,
    };
  };

  // Out along the chosen gating axis (gate-to-riser line by default, or the
  // user's sprueAtMm / riserAtMm sides). If an exterior point lies inside a
  // hole or concave bay so marching toward it crosses back through metal, fall
  // back to marching radially outward from the part's centre.
  const standOffAvoidingBay = (
    from: { x: number; y: number },
    dx: number,
    dy: number,
    clearance: number,
    asked: { x: number; y: number } | null,
  ) => {
    const first = standOff(from, dx, dy, clearance);
    if (asked && Math.hypot(asked.x - from.x, asked.y - from.y) > Math.max(res, 1) && first.exit > Math.max(res, 0.5) * 2.5) {
      const rx = from.x, ry = from.y;
      if (Math.hypot(rx, ry) > 1e-6) {
        const radial = standOff(from, rx, ry, clearance);
        if (radial.exit < first.exit) return radial;
      }
    }
    return first;
  };
  const sprueStand = standOffAvoidingBay(gatePt, sprueAwayX, sprueAwayY, gap + sprueDia / 2, !lostPla ? askedSprue : null);
  const sprueAt = sprueStand.stand;
  const gateAtPart = sprueStand.edge;
  const riserStand = standOffAvoidingBay(riserPt, riserAwayX, riserAwayY, gap + riserDia / 2, !lostPla && riserWanted ? askedRiser : null);
  const riserStandAt = riserStand.stand;
  const fmtInt = (v: number) => String(Math.round(v) || 0);
  if (opts.addGating && !lostPla && askedSprue) {
    const distToGate = Math.hypot(gateAtPart.x - askedSprue.x, gateAtPart.y - askedSprue.y);
    const distToSprue = Math.hypot(sprueAt.x - askedSprue.x, sprueAt.y - askedSprue.y);
    if (Math.min(distToGate, distToSprue) > Math.max(10, 2 * res)) {
      warnings.push(
        `The sprue position is ${distToGate.toFixed(0)} mm from the parting-line edge; the gate is placed at the nearest edge, (${fmtInt(gateAtPart.x + cx)}, ${fmtInt(gateAtPart.y + cy)} mm).`,
      );
    }
  }
  if (opts.addGating && !lostPla && riserWanted && askedRiser) {
    const distToEdge = Math.hypot(riserStand.edge.x - askedRiser.x, riserStand.edge.y - askedRiser.y);
    const distToRiser = Math.hypot(riserStandAt.x - askedRiser.x, riserStandAt.y - askedRiser.y);
    if (Math.min(distToEdge, distToRiser) > Math.max(10, 2 * res)) {
      warnings.push(
        `The riser position is ${distToEdge.toFixed(0)} mm from the parting-line edge; the riser neck is placed at the nearest edge, (${fmtInt(riserStand.edge.x + cx)}, ${fmtInt(riserStand.edge.y + cy)} mm).`,
      );
    }
  }
  if (opts.addGating && !lostPla && riserWanted) {
    const colDistMm = Math.hypot(sprueAt.x - riserStandAt.x, sprueAt.y - riserStandAt.y) * grow;
    const minTouchMm = (sprueDia + riserDia) / 2;
    const sandWallMm = colDistMm - minTouchMm;
    if (sandWallMm < 0) {
      warnings.push(
        `The sprue and riser overlap (centres ${colDistMm.toFixed(0)} mm apart, need > ${Math.ceil(minTouchMm)} mm); move sprue_at_mm and riser_at_mm further apart.`,
      );
    } else if (sandWallMm < 4) {
      warnings.push(
        `Only ${sandWallMm.toFixed(1)} mm of sand separates the sprue and riser; move sprue_at_mm and riser_at_mm further apart so the sand wall holds.`,
      );
    }
  }

  const gateLen = Math.min(5, Math.max(2, sprueDia));
  let gatingVolumeMm3 = 0;
  let lostPlaSprueHeightMm = 0;
  // The top of the printed rig, whatever the route: the flask has to swallow it.
  let rigTopZ = gPartH;
  // Where the metal goes in, filled by whichever branch builds the rig.
  const gateAt = { x: 0, y: 0 };
  /** Lost PLA: where each vent leaves the casting, pattern coordinates, mm. */
  const ventsMm: CastSummary['ventsMm'] = [];
  /** Lost PLA: pockets left holding air because no vent fits clear of the sprue. */
  let unventedPockets = 0;
  /** Sand: the sprue and open riser, printed loose rather than fused on. */
  const loosePins: LoosePin[] = [];
  const loosePinsWanted = !lostPla && opts.sandPins !== 'fused';
  if (opts.addGating && !lostPla) {
    // Everything below is laid out along the gate-to-riser line rather than
    // along X, so the rig follows the casting whichever way it lies.
    const gateG = { x: gateAtPart.x * grow, y: gateAtPart.y * grow };
    const sprueG = { x: sprueAt.x * grow, y: sprueAt.y * grow };
    gateAt.x = gateG.x; gateAt.y = gateG.y;
    // Downsprue, from the bed up to the top of the cope, with a gentle 1.5°
    // foundry taper widening toward the cope top so it draws cleanly from
    // rammed sand and resists aspiration. Below the parting plane it moulds a
    // sprue well in the drag; slender sprues (< ⌀6 mm) flare their foot for bed
    // grip. Optional pouring cup flares a basin at the cope top.
    const sprueR = sprueDia / 2;
    const sprueFootR = Math.max(sprueR, Math.min(3.5, Math.max(sprueR, 3.0)));
    const flareRoom = partingZ > 1.0 ? Math.min(partingZ * 0.5, sprueTop * 0.25) : Math.min(2.0, sprueTop * 0.25);
    const copeSprueH = Math.max(0, sprueTop - partingZ);
    const sprueTaperR = sprueR + Math.min(sprueR * 0.35, copeSprueH * Math.tan((1.5 * Math.PI) / 180));
    const sandCupH = opts.pouringCup ? Math.min(copeSprueH * 0.4, Math.max(8, Math.min(sprueDia * 1.4, 16))) : 0;
    const sandCupR = opts.pouringCup ? Math.max(9, sprueTaperR + Math.min(2 * sprueR, 10)) : sprueTaperR;
    const sprueStopsSand: Array<{ z: number; r: number }> = [];
    if (sprueFootR > sprueR + 0.05 && flareRoom >= sprueFootR - sprueR + 0.4) {
      const footFlat = 0.4;
      sprueStopsSand.push(
        { z: 0, r: sprueFootR },
        { z: footFlat, r: sprueFootR },
        { z: footFlat + (sprueFootR - sprueR), r: sprueR },
      );
    } else {
      sprueStopsSand.push({ z: 0, r: sprueR });
    }
    if (partingZ > sprueStopsSand[sprueStopsSand.length - 1].z + 0.2 && partingZ < sprueTop - 0.2) {
      sprueStopsSand.push({ z: partingZ, r: sprueR });
    }
    if (sandCupH > 0.5 && sprueTop - sandCupH > sprueStopsSand[sprueStopsSand.length - 1].z + 0.2) {
      const cupBaseR = sprueR + ((sprueTop - sandCupH - partingZ) / Math.max(copeSprueH, 1e-6)) * (sprueTaperR - sprueR);
      sprueStopsSand.push({ z: sprueTop - sandCupH, r: Math.max(sprueR, cupBaseR) });
      sprueStopsSand.push({ z: sprueTop, r: sandCupR });
    } else {
      sprueStopsSand.push({ z: sprueTop, r: sprueTaperR });
    }
    rigTopZ = Math.max(rigTopZ, sprueTop);
    // Runner along the parting plane, from the sprue to the gate — with a short
    // overlap bite into the rim of the part so it fuses cleanly without an
    // internal coplanar seam at the outer edge.
    const runLen = Math.hypot(sprueG.x - gateG.x, sprueG.y - gateG.y);
    const backX = (gateG.x - sprueG.x) / (runLen || 1), backY = (gateG.y - sprueG.y) / (runLen || 1);
    const gateBite = Math.min(gateLen, Math.max(1.5, sprueStand.exit * grow * 0.35));
    const gateEndX = gateG.x + backX * gateBite, gateEndY = gateG.y + backY * gateBite;
    const partCopeAtGate = Math.max(0, (sprueStand.edgeTop - parting) * grow);
    const partDragAtGate = Math.max(0, (parting - sprueStand.edgeBot) * grow);
    const minRunnerThickness = Math.min(runnerH, 4);
    const gateRunH = Math.min(runnerH, Math.max(minRunnerThickness, partCopeAtGate + partDragAtGate));
    const gateZ0 = partCopeAtGate >= gateRunH ? partingZ : Math.max(0, partingZ + partCopeAtGate - gateRunH);
    appendBeam(pat, gateEndX, gateEndY, sprueG.x, sprueG.y, runnerH, gateZ0, gateZ0 + gateRunH);
    gatingVolumeMm3 += (runLen + gateBite) * runnerH * gateRunH;
    // The downsprue is printed now the runner's top is known: a loose pin
    // stands on a stub that rises clear of it.
    const looseSprue = loosePinsWanted ? splitLooseColumn('sprue', sprueG.x, sprueG.y, sprueStopsSand, partingZ, gateZ0 + gateRunH) : null;
    if (looseSprue) {
      const start = pat.length;
      appendLathe(pat, sprueG.x, sprueG.y, looseSprue.stay, 24);
      loosePins.push({ ...looseSprue.pin, stayRange: [start, pat.length] });
    } else {
      appendRevolutionStack(pat, sprueG.x, sprueG.y, sprueStopsSand, 24);
    }
    gatingVolumeMm3 += stackVolumeMm3(looseSprue ? looseSprue.envelope : sprueStopsSand);
    let floatingRunner = gateZ0 > 0.5;
    if (riserWanted) {
      // Riser on the far side: a side feeder standing on the parting plane and
      // joined to the casting's rim by a neck along it, 1.5 diameters tall rather
      // than as tall as the part happens to be. Feeding is a question of
      // modulus, not of height — a column taller than this has frozen at the
      // top before its metal is called for.
      const riserG = { x: riserStandAt.x * grow, y: riserStandAt.y * grow };
      const riserEdgeG = { x: riserStand.edge.x * grow, y: riserStand.edge.y * grow };
      const neckSpan = Math.hypot(riserEdgeG.x - riserG.x, riserEdgeG.y - riserG.y);
      const inX = (riserEdgeG.x - riserG.x) / (neckSpan || 1), inY = (riserEdgeG.y - riserG.y) / (neckSpan || 1);
      const neckBite = Math.min(gateLen, Math.max(1.5, riserStand.exit * grow * 0.35));
      const neckEndX = riserEdgeG.x + inX * neckBite, neckEndY = riserEdgeG.y + inY * neckBite;
      const partCopeAtRiser = Math.max(0, (riserStand.edgeTop - parting) * grow);
      const partDragAtRiser = Math.max(0, (parting - riserStand.edgeBot) * grow);
      const neckRunH = Math.min(runnerH, Math.max(minRunnerThickness, partCopeAtRiser + partDragAtRiser));
      const neckZ0 = partCopeAtRiser >= neckRunH ? partingZ : Math.max(0, partingZ + partCopeAtRiser - neckRunH);
      appendBeam(pat, riserG.x, riserG.y, neckEndX, neckEndY, runnerH, neckZ0, neckZ0 + neckRunH);
      gatingVolumeMm3 += (neckSpan + neckBite) * runnerH * neckRunH;
      if (neckZ0 > 0.5) floatingRunner = true;
      // Its working height is measured from the plane, and it reaches down to
      // the neck's floor. It used to stand on the bed as one column, and all of
      // it below the neck fed nothing: a ball parted at its middle carried
      // 100 g of dead aluminium under its riser, and a warning that the gating
      // outweighed the part. Below the neck it is a 45° cone onto a slim post,
      // which still prints standing on the bed and still draws from the drag.
      // When Cope + Drag height is set, keep a blind riser inside the cope if it
      // fits, or cap it at the cope top so it strikes off flush with the sprue.
      const rawRiserH = riserDia * 1.5;
      const openRiserH = Math.max(sprueTop - partingZ, rawRiserH);
      const riserH = opts.riserType === 'open'
        ? (halfFlaskMm > 0 ? halfFlaskMm : openRiserH)
        : (halfFlaskMm > 0 ? Math.min(rawRiserH, halfFlaskMm) : rawRiserH);
      if (opts.riserType !== 'open' && halfFlaskMm > 0 && rawRiserH > halfFlaskMm + 0.5) {
        warnings.push(
          `Riser height capped at ${Math.round(halfFlaskMm)} mm (open riser flush with the cope top) to fit the ${Math.round(opts.copeDragHeightMm)} mm Cope + Drag flask.`
        );
      }
      const riserR = riserDia / 2;
      const postR = Math.min(riserR, Math.max(3, riserR * 0.25));
      const coneH = Math.min(neckZ0, riserR - postR);
      const postTop = neckZ0 - coneH;
      const stops: Array<{ z: number; r: number }> = [
        ...(postTop > 1e-6 ? [{ z: 0, r: postR }] : []),
        { z: postTop, r: riserR - coneH },
        { z: neckZ0, r: riserR },
        { z: partingZ + riserH, r: riserR },
      ];
      // An open riser comes out through the cope top like the sprue, so it is
      // a loose pin too; a blind one stays in the cope's underside and lifts
      // off with it.
      const looseRiser = loosePinsWanted && opts.riserType === 'open'
        ? splitLooseColumn('riser', riserG.x, riserG.y, stops, partingZ, neckZ0 + neckRunH)
        : null;
      if (looseRiser) {
        const start = pat.length;
        appendLathe(pat, riserG.x, riserG.y, looseRiser.stay, 32);
        loosePins.push({ ...looseRiser.pin, stayRange: [start, pat.length] });
      } else {
        appendRevolutionStack(pat, riserG.x, riserG.y, stops, 32);
      }
      gatingVolumeMm3 += stackVolumeMm3(looseRiser ? looseRiser.envelope : stops);
      rigTopZ = Math.max(rigTopZ, partingZ + riserH);
    }
    if (floatingRunner && !opts.splitPattern) {
      warnings.push(
        `The parting plane at ${parting.toFixed(1)} mm lifts the gating runners above the print bed; enable slicer supports under the runners (or print the pattern split at the parting plane).`
      );
    }
  } else if (opts.addGating && lostPla) {
    // Burnout gating is a different shape of thing, because nothing rams it and
    // nothing pulls it: it has to be fused to the pattern, it has to be where
    // the molten PLA can run out of it, and it doubles as the feeder, since a
    // flask has no room for a riser standing off to one side.
    //
    //   - The sprue lands on the section that freezes last — the heaviest lump
    //     by modulus, the ball on the end rather than the long thin arm that
    //     carries it. The cup above it is the only feeder this rig has, so it
    //     has to be over the metal that will pull a sink, and a sprue put
    //     anywhere else feeds the casting through the very section that freezes
    //     first. (It used to go on the highest point, which is the same place
    //     only by luck.) It attaches at the top of that column, so it rises
    //     through air rather than back down into the pattern.
    //   - The cup on top is a cone, which is both the pouring basin and the
    //     head of metal that feeds the shrinkage as the casting freezes.
    //   - Vents rise from the far high points. Investment is not permeable the
    //     way sand is, so without them the air in a blind pocket stops the
    //     metal dead, and the burnout gas has nowhere to leave from either.
    // The heavy section's plan centroid, snapped to the nearest column that
    // actually has metal under it — a centroid can fall down a hole, and a
    // sprue has to land on something. In part coordinates, grown to the pattern
    // when it is drawn.
    let attX = 0, attY = 0, attTop = partH;
    const asked = opts.sprueAtMm && opts.sprueAtMm.every(Number.isFinite) ? { x: opts.sprueAtMm[0] - cx, y: opts.sprueAtMm[1] - cy } : null;
    const aimAt = asked ?? heavy ?? { x: 0, y: 0 };
    let bestScore = -Infinity;
    for (let j = 0; j < rows; j++) {
      for (let i = 0; i < cols; i++) {
        const k = j * cols + i;
        if (!hit[k] || thickness[k] <= 0) continue;
        const x = bounds2d.minX + (i * (bounds2d.maxX - bounds2d.minX)) / (cols - 1);
        const y = bounds2d.minY + (j * (bounds2d.maxY - bounds2d.minY)) / (rows - 1);
        // Nearest to the heavy section, with a nudge towards the thicker of two
        // equally close columns so the sprue sits on the bulk of it rather than
        // on the skin at its edge.
        const score = -Math.hypot(x - aimAt.x, y - aimAt.y) + 0.1 * thickness[k];
        if (score > bestScore) { bestScore = score; attX = x; attY = y; attTop = top[k]; }
      }
    }
    if (asked && Math.hypot(attX - asked.x, attY - asked.y) > Math.max(3, 2 * res)) {
      warnings.push(`The sprue position is ${Math.hypot(attX - asked.x, attY - asked.y).toFixed(0)} mm off the part; it is fused on at the nearest metal, (${(attX + cx).toFixed(0)}, ${(attY + cy).toFixed(0)} mm).`);
    }
    // A sprue widened to feed stops short of anything standing taller beside
    // where it lands, by room for that feature's vent (as `fits` below needs
    // it): it would swallow the feature, which goes with the sprue when it is
    // cut off, or leave its air no way out.
    if (opts.sprueDiaMm <= 0 && sprueDia > pourDia) {
      const VENT_ROOM_MM = 2 + 2; // the gap to the sprue, and the widest rod's radius
      let wideR = sprueDia / 2;
      const reach = (wideR * 1.35 + VENT_ROOM_MM) / grow;
      for (let j = 0; j < rows; j++) {
        const y = colY(j);
        if (Math.abs(y - attY) > reach) continue;
        for (let i = 0; i < cols; i++) {
          const k = j * cols + i;
          if (!hit[k] || thickness[k] <= 0 || top[k] <= attTop + 0.5) continue;
          const d = Math.hypot(colX(i) - attX, y - attY) * grow;
          if (wideR * 1.35 + VENT_ROOM_MM > d) wideR = Math.max(0, (d - VENT_ROOM_MM) / 1.35);
        }
      }
      sprueDia = Math.max(pourDia, 2 * wideR);
    }
    const sprueR = sprueDia / 2;
    // Helper: find the lowest top and highest bottom within a footprint radius
    // (in part coords) so a sprue or vent embeds below any embossed relief valleys
    // rather than balancing on the tip of a relief peak, without punching through
    // the back of a thin part.
    const footprintZ = (cxPart: number, cyPart: number, rPart: number, fallbackTop: number) => {
      let minTop = fallbackTop;
      let maxBot = 0;
      const rSearch = Math.max(rPart, res * 1.5);
      for (let j = 0; j < rows; j++) {
        const y = bounds2d.minY + (j * (bounds2d.maxY - bounds2d.minY)) / (rows - 1);
        if (Math.abs(y - cyPart) > rSearch) continue;
        for (let i = 0; i < cols; i++) {
          const x = bounds2d.minX + (i * (bounds2d.maxX - bounds2d.minX)) / (cols - 1);
          if (Math.hypot(x - cxPart, y - cyPart) > rSearch) continue;
          const k = j * cols + i;
          if (!hit[k] || thickness[k] <= 0) continue;
          if (top[k] < minTop) minTop = top[k];
          if (bottom[k] > maxBot) maxBot = bottom[k];
        }
      }
      return { minTop: minTop * grow, maxTop: fallbackTop * grow, maxBot: maxBot * grow };
    };
    gateAt.x = attX * grow; gateAt.y = attY * grow;
    const sprueFp = footprintZ(attX, attY, sprueR / grow, attTop);
    const sprueZ0 = Math.max(sprueFp.maxBot + 0.8, Math.min(sprueFp.minTop - 1.5, sprueFp.maxTop - 2));
    // The cup has to finish above everything, not just above whatever the sprue
    // happens to stand on: it is the top of the flask and the thing the metal
    // is poured into. A sprue rooted on a low heavy section still rises clear
    // of the tallest part of the pattern first.
    // Two diameters clear, but a fat feeding sprue only as far as it needs to be: its metal is scrap.
    const sprueZ1 = Math.max(attTop * grow, gPartH) + Math.max(12, Math.min(sprueDia * 2, 20));
    // Flared base fillet where the sprue meets the pattern so it cannot snap off
    // along a single horizontal layer line when pried from the build plate,
    // and pouring cup cone opening out to three sprue diameters at the top —
    // emitted as one continuous revolution surface with no internal diaphragms.
    const sprueFilletZ1 = Math.min(sprueZ1, sprueFp.maxTop + Math.min(2.5, sprueR * 0.6));
    // A basin to pour into: three sprue diameters across a thin sprue, a 10 mm
    // lip round a fat one, whose own metal is the feed reserve already.
    const cupH = Math.max(8, Math.min(sprueDia * 1.6, 20));
    const cupR = Math.max(9, sprueR + Math.min(2 * sprueR, 10));
    const sprueStops: Array<{ z: number; r: number }> =
      sprueFilletZ1 > sprueZ0 + 0.5
        ? [
            { z: sprueZ0, r: sprueR * 1.35 },
            { z: sprueFilletZ1, r: sprueR },
            ...(sprueZ1 > sprueFilletZ1 + 1e-6 ? [{ z: sprueZ1, r: sprueR }] : []),
            { z: sprueZ1 + cupH, r: cupR },
          ]
        : [
            { z: sprueZ0, r: sprueR },
            { z: sprueZ1, r: sprueR },
            { z: sprueZ1 + cupH, r: cupR },
          ];
    appendRevolutionStack(pat, attX * grow, attY * grow, sprueStops, 24);
    lostPlaSprueHeightMm = Math.max(0, sprueZ1 + cupH - sprueZ0);
    gatingVolumeMm3 += Math.PI * sprueR * sprueR * Math.max(0, sprueZ1 - sprueZ0);
    gatingVolumeMm3 += (Math.PI * cupH * (sprueR * sprueR + sprueR * cupR + cupR * cupR)) / 3;
    rigTopZ = Math.max(rigTopZ, sprueZ1 + cupH);
    // Vents: one for every pocket that would hold air, and one at the far end
    // of the casting, each up to the cup rim. Not the two highest points: a
    // second boss lower than the first, or a pocket under a ledge, holds its
    // own air whatever the peak is doing. The cavity is read as it will be
    // filled — the part with the sprue standing in it, each solid on its own —
    // so the sprue's own pocket reads as open and only the others are vented.
    // Rods are 3 to 4 mm: thinner printed rods snap while the flask is
    // invested. Only a feature finer than that gets a finer rod (below).
    const ventDia = opts.ventDiaMm && opts.ventDiaMm > 0 ? opts.ventDiaMm : Math.max(3, Math.min(4, sprueDia * 0.35));
    const ventR = ventDia / 2;
    const maxVents = opts.maxVents !== undefined && opts.maxVents >= 0 ? Math.round(opts.maxVents) : MAX_BURNOUT_VENTS;
    const wantVents = opts.includeVents !== false && maxVents > 0;
    const cavity: number[] = Array.from(part);
    const cavityIds: number[] = solidIds.length * 9 >= part.length ? solidIds.slice(0, part.length / 9) : new Array(part.length / 9).fill(0);
    const before = cavity.length;
    appendCylinder(cavity, attX, attY, sprueZ0 / grow, rigTopZ / grow, sprueR / grow);
    let sprueId = 1;
    for (const id of cavityIds) if (id >= sprueId) sprueId = id + 1;
    for (let t = before / 9; t < cavity.length / 9; t++) cavityIds.push(sprueId);
    // A vent has to stay clear of the sprue and of the cup that opens out above
    // it — one that broke into either would be a second downsprue, feeding the
    // pocket instead of venting it. Far enough out, a rod runs straight up to
    // the rim beside the cup. Closer in, it rises clear of the sprue, then
    // leans out at 45° under the cup until it clears the rim, then goes up. At
    // the rim it stands well off the cup, so a splash over the lip cannot run
    // down it and choke its pocket.
    //
    // A rod is never wider than the feature it vents (no collar to grind off
    // a fine prong), down to the thinnest rod worth printing; a spot where not
    // even that sits on the feature is no place for a vent.
    const SPRUE_GAP_MM = 2;
    const RIM_GAP_MM = 4;
    const MIN_VENT_R_MM = 0.75;
    const rodR = (insetMm: number) => Math.min(ventR, insetMm);
    const fits = (xPart: number, yPart: number, _z: number, _floor: number, insetPart: number) => {
      const r = rodR(insetPart * grow);
      if (r < MIN_VENT_R_MM) return 'too-fine' as const;
      return Math.hypot((xPart - attX) * grow, (yPart - attY) * grow) >= sprueR * 1.35 + r + SPRUE_GAP_MM ? 'ok' as const : 'blocked' as const;
    };
    const plan = wantVents
      ? planBurnoutVents(
          Float64Array.from(cavity),
          rigTopZ / grow,
          {
            minDepthMm: MIN_BURNOUT_POCKET_MM / grow,
            minAirMm3: MIN_BURNOUT_AIR_MM3 / (grow * grow * grow),
            maxVents,
            farEndMm: Math.max(25, 5 * sprueDia) / grow,
            fits,
          },
          cavityIds,
        )
      : { vents: [], unventable: [], tooFine: [], leftOver: 0, leftOverAt: [], unreached: [] };
    unventedPockets = plan.unventable.length + plan.tooFine.length;
    const placeOf = (p: { x: number; y: number; z: number }) => `${(p.z * grow).toFixed(0)} mm up at (${(p.x * grow).toFixed(0)}, ${(p.y * grow).toFixed(0)})`;
    const listed = (ps: { x: number; y: number; z: number }[]) => ps.slice(0, 3).map(placeOf).join('; ') + (ps.length > 3 ? '; and more' : '');
    if (plan.leftOver > 0) {
      const where = plan.leftOverAt.length ? ` Unvented: ${listed(plan.leftOverAt)}.` : '';
      warnings.push(
        (plan.vents.length >= maxVents
          ? `Air is trapped in ${plan.vents.length + plan.leftOver} places; the ${maxVents} deepest are vented.`
          : `Air is trapped in more places than could be vented (${plan.vents.length} vented).`) +
        `${where} Turning the part to stand another way may trap less.`
      );
    }
    for (const u of plan.unventable) {
      warnings.push(
        `Air is trapped ${(u.z * grow).toFixed(0)} mm up at (${(u.x * grow).toFixed(0)}, ${(u.y * grow).toFixed(0)}), where no vent fits clear of the sprue. Move the sprue or turn the part.`
      );
    }
    if (plan.tooFine.length > 0) {
      const deepest = Math.max(...plan.tooFine.map((f) => f.depthMm)) * grow;
      warnings.push(
        `${plan.tooFine.length === 1 ? 'A pocket is' : `${plan.tooFine.length} pockets are`} too fine for a vent rod (up to ${deepest.toFixed(1)} mm of air; ${listed(plan.tooFine)}), so the investment has to breathe ${plan.tooFine.length === 1 ? 'it' : 'them'}; a vacuum-assisted pour helps.`
      );
    }
    if (plan.unreached.length > 0) {
      const one = plan.unreached.length === 1;
      warnings.push(
        `${one ? 'A piece' : `${plan.unreached.length} pieces`} of the part (${listed(plan.unreached)}) ${one ? 'is' : 'are'} not joined to the rest, so the metal from the sprue never reaches ${one ? 'it' : 'them'}. Join ${one ? 'it' : 'them'} on, or cast ${one ? 'it' : 'them'} separately.`
      );
    }
    for (const pv of plan.vents) {
      const v = { x: pv.x * grow, y: pv.y * grow, z: pv.z * grow, floorZ: pv.floorZ * grow };
      const r = rodR(pv.insetMm * grow);
      // Rooted part way into the metal under the ceiling and never through its
      // floor — nor above the ceiling, however thin the metal there — with a
      // flared foot so it cannot snap off along one layer line, the flare no
      // wider than the feature under it.
      const thick = Math.max(0, v.z - v.floorZ);
      const z0 = Math.min(v.z - Math.min(0.2, 0.5 * thick), Math.max(v.floorZ + 0.4 * thick, v.z - Math.max(1.2, r)));
      const footR = Math.min(r * 1.5, Math.max(r, pv.insetMm * grow));
      const filletTop = Math.min(rigTopZ, v.z + Math.min(2.0, r * 0.9));
      const ventStops: Array<{ z: number; r: number }> = [
        { z: z0, r },
        ...(footR > r + 1e-6 && filletTop > v.z + 0.2 ? [{ z: v.z, r: footR }, { z: filletTop, r }] : []),
        { z: rigTopZ, r },
      ];
      const footH = footR > r + 1e-6 ? Math.max(0, filletTop - v.z) : 0;
      gatingVolumeMm3 += (Math.PI * footH * (footR * footR + footR * r + r * r)) / 3;
      const riseFrom = v.z + footH;
      const offX = v.x - attX * grow, offY = v.y - attY * grow;
      const d = Math.hypot(offX, offY);
      const lean = cupR + r + RIM_GAP_MM - d;
      if (lean <= 0) {
        appendRevolutionStack(pat, v.x, v.y, ventStops, 16);
        gatingVolumeMm3 += Math.PI * r * r * Math.max(0, rigTopZ - riseFrom - pv.metalAboveMm * grow);
      } else {
        // Up, out under the cup, up again. Each upright overlaps the lean by
        // its radius so the elbows close.
        const ux = offX / d, uy = offY / d;
        const bendTop = Math.max(sprueZ1 - 1, riseFrom + 2 + lean);
        const bendBot = bendTop - lean;
        const ox = v.x + ux * lean, oy = v.y + uy * lean;
        const lower = ventStops.filter((st) => st.z < bendBot);
        appendRevolutionStack(pat, v.x, v.y, [...lower, { z: bendBot + r, r }], 16);
        appendTube(pat, [v.x, v.y, bendBot], [ox, oy, bendTop], r, 16);
        appendRevolutionStack(pat, ox, oy, [{ z: bendTop - r, r }, { z: rigTopZ, r }], 16);
        gatingVolumeMm3 += Math.PI * r * r * (
          Math.max(0, bendBot - riseFrom - pv.metalAboveMm * grow) + lean * Math.SQRT2 + (rigTopZ - bendTop)
        );
      }
      ventsMm.push({ x: v.x, y: v.y, z: v.z, reason: pv.reason });
    }
  }

  // What to melt. Not a multiplier: the metal that has to go in the crucible is
  // the metal that ends up in the mould — the cavity, which is the pattern's
  // size and so the part grown by the shrink allowance, plus every channel
  // printed above — with a tenth on top for the pouring basin, the skull left
  // in the crucible and the dribble that misses. A flat 1.6x got this badly
  // wrong on small parts, where the sprue alone outweighs the casting.
  const mouldVolumeMm3 = partVolumeMm3 * grow * grow * grow + gatingVolumeMm3;
  const mouldMetalG = (mouldVolumeMm3 / 1000) * metal.densityGcm3;
  const pourWeightG = mouldMetalG + Math.max(1, mouldMetalG * 0.1);

  // Two sanity checks on the rig as a whole, because every number above is
  // locally reasonable and the result can still be something nobody would pour.
  // A tall, skeletal scene — a pendulum on a post, a bracket on a column — has
  // a bounding box the sprue has to top, and the channels then hold more metal
  // than the casting does. That is worth saying out loud rather than leaving
  // for someone to notice in the pattern preview.
  const castingMetalG = ((partVolumeMm3 * grow * grow * grow) / 1000) * metal.densityGcm3;
  const gatingMetalG = (gatingVolumeMm3 / 1000) * metal.densityGcm3;
  // A burnout sprue sized to feed a chunky casting outweighs it by design; height is not why.
  const fedByWidth = lostPla && opts.sprueDiaMm <= 0 && feedDia > pourDia;
  if (opts.addGating && gatingMetalG > castingMetalG && !fedByWidth) {
    warnings.push(
      `Gating mass (${Math.round(gatingMetalG)} g) exceeds part mass (${Math.round(castingMetalG)} g) across the ${Math.round(gPartH)} mm pattern height. Consider orienting the part flat or casting in sections.`
    );
  }

  // --- The flask and the mix it takes, for burnout ---------------------------
  // Only meaningful for lost PLA, where the pattern is buried rather than
  // rammed. A round flask with 12 mm of investment at the sides and under the
  // base: less than that and the shell cracks off the moment steam tries to get
  // out. The cup is meant to finish flush with the top of the flask, so the
  // flask is exactly as tall as the rig plus that base clearance. Set
  // plaster-silica investment runs about 1.75 g/cm³, mixed 100 parts powder to
  // 40 parts water by weight, so the mass that fills the flask around the
  // pattern divides straight into the two numbers to weigh out.
  const INVESTMENT_WALL_MM = 12;
  const INVESTMENT_DENSITY_GCM3 = 1.75;
  let flaskDiaMm = 0, flaskHeightMm = 0, investmentPowderG = 0, investmentWaterG = 0, patternPlasticG = 0;
  if (lostPla) {
    // Round the whole rig — the cup and any vent leaning out under it overhang
    // the part — measured from the flask's axis, the part's centre.
    let rigR = Math.hypot(gPartW, gPartD) / 2;
    for (let i = 0; i < pat.length; i += 3) rigR = Math.max(rigR, Math.hypot(pat[i], pat[i + 1]));
    const rigSpan = 2 * rigR;
    flaskDiaMm = rigSpan + 2 * INVESTMENT_WALL_MM;
    flaskHeightMm = rigTopZ + INVESTMENT_WALL_MM;
    const flaskVolMm3 = (Math.PI * flaskDiaMm * flaskDiaMm * flaskHeightMm) / 4;
    const patternVolMm3 = partVolumeMm3 * grow * grow * grow + gatingVolumeMm3;
    const investmentVolCm3 = Math.max(0, flaskVolMm3 - patternVolMm3) / 1000;
    const investmentG = investmentVolCm3 * INVESTMENT_DENSITY_GCM3;
    investmentPowderG = investmentG / 1.4;
    investmentWaterG = investmentPowderG * 0.4;
    // Filament: PLA at 1.24 g/cm³, printed at about a third solid — the walls
    // and sparse infill this pattern wants, not a solid block, since every gram
    // of it has to burn away and leave nothing behind.
    patternPlasticG = (patternVolMm3 / 1000) * 1.24 * 0.33;
    if (patternVolMm3 > 120_000) {
      warnings.push(
        `Large burnout volume (${Math.round(patternVolMm3).toLocaleString()} mm³): print with 2–3 walls, ~10% infill, and a drain hole into the sprue so thermal expansion does not crack the investment.`
      );
    }
    const minMetalMm = castMaterial(metal.id).minSectionMm;
    const partM = new Float64Array(part.length);
    for (let i = 0; i < part.length; i++) partM[i] = part[i] / 1000;
    const thinFeature = thinnestWall(partM, minMetalMm);
    const minDimMm = Math.min(partW, partD, partH);
    const measuredMinMm = thinFeature && thinFeature.share > 0.01 ? Math.min(minDimMm, thinFeature.mm) : minDimMm;
    if (measuredMinMm < minMetalMm) {
      warnings.push(
        `Sections down to ~${measuredMinMm.toFixed(1)} mm (below ${metal.label}'s ${minMetalMm} mm minimum); thin sections may require a hot flask or vacuum/centrifugal assist to fill completely.`
      );
    }
  }

  if (lostPla && (flaskDiaMm > 200 || flaskHeightMm > 300)) {
    warnings.push(
      `Flask size is ⌀${Math.round(flaskDiaMm)} × ${Math.round(flaskHeightMm)} mm (~${(investmentPowderG / 1000).toFixed(1)} kg investment); consider casting in sections.`
    );
  } else if (!lostPla && Math.max(gPartW, gPartD, rigTopZ) > 300) {
    warnings.push(
      `Rig envelope is ${Math.round(gPartW)} × ${Math.round(gPartD)} × ${Math.round(rigTopZ)} mm; consider casting in sections.`
    );
  }

  // Optional split at the parting plane (Sand): clips into cope & drag halves,
  // caps the cut plane, and lays both halves flat on Z = 0 side by side.
  let outPat: number[] = pat;
  let copeStl: Uint8Array | undefined;
  let dragStl: Uint8Array | undefined;
  let didSplitPattern = false;
  if (!lostPla && opts.splitPattern) {
    if (partingZ > 0.5 && partingZ < gPartH - 0.5) {
      const split = splitSoupAtZ(pat, partingZ);
      if (split.cope.length > 0 && split.drag.length > 0) {
        copeStl = trisToBinaryStl(split.cope);
        dragStl = trisToBinaryStl(split.drag);
        outPat = split.plated;
        didSplitPattern = true;
      }
    } else {
      warnings.push('Pattern is already parted at the base/top; split_pattern is not needed.');
    }
  }

  // Check actual Z = 0 bed contact of the pattern so masters balancing on curved
  // bottoms, gear teeth, or tiny legs (< 12 mm²) get a clear brim/raft warning
  // before breaking a nozzle on layer 1.
  {
    let bedAreaMm2 = 0;
    for (let i = 0; i + 8 < outPat.length; i += 9) {
      const z0 = outPat[i + 2], z1 = outPat[i + 5], z2 = outPat[i + 8];
      if (z0 > 0.25 && z1 > 0.25 && z2 > 0.25) continue;
      if (Math.max(z0, z1, z2) > 0.25) continue;
      const ux = outPat[i + 3] - outPat[i], uy = outPat[i + 4] - outPat[i + 1], uz = z1 - z0;
      const vx = outPat[i + 6] - outPat[i], vy = outPat[i + 7] - outPat[i + 1], vz = z2 - z0;
      const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      const len = Math.hypot(nx, ny, nz);
      if (len > 1e-12 && nz / len < -0.85) bedAreaMm2 += len / 2;
    }
    if (bedAreaMm2 < 12 && gPartH > 5) {
      warnings.push(
        `Pattern has minimal flat bed contact (~${bedAreaMm2.toFixed(1)} mm² at Z = 0); orient a flat face down or enable a brim/raft and tree supports in your slicer so first-layer islands stay anchored.`,
      );
    }
  }

  // Loose pins go on the same plate, upside down in a row clear of the
  // pattern, so the one file prints the whole rig and a 3MF made from it keeps
  // each pin its own object (footprints apart).
  let pinsStl: Uint8Array | undefined;
  let rigStl: Uint8Array | undefined;
  if (loosePins.length) {
    let maxX = -Infinity, minY = Infinity;
    for (let i = 0; i < outPat.length; i += 3) {
      maxX = Math.max(maxX, outPat[i]);
      minY = Math.min(minY, outPat[i + 1]);
    }
    const pinsAlone: number[] = [];
    const plate = outPat === pat ? [...pat] : outPat;
    let y = minY;
    for (const pin of loosePins) {
      const px = maxX + 10 + pin.maxR;
      appendPinOnBed(plate, pin, px, y + pin.maxR);
      appendPinOnBed(pinsAlone, pin, 0, y - minY + pin.maxR);
      y += 2 * pin.maxR + 8;
    }
    outPat = plate;
    pinsStl = trisToBinaryStl(pinsAlone);
    // The rig as rammed is the pattern with each stub and its pin as one
    // column: built as stub + pin, their shared rings make edges four faces
    // meet at, and the socket a sealed void, which no solid takes.
    const rig: number[] = [];
    let at = 0;
    for (const pin of [...loosePins].sort((a, b) => a.stayRange![0] - b.stayRange![0])) {
      for (let i = at; i < pin.stayRange![0]; i++) rig.push(pat[i]);
      at = pin.stayRange![1];
    }
    for (let i = at; i < pat.length; i++) rig.push(pat[i]);
    for (const pin of loosePins) appendRevolutionStack(rig, pin.x, pin.y, pin.envelope, 32);
    rigStl = trisToBinaryStl(rig);
  }

  const patternStl = trisToBinaryStl(outPat);

  return {
    success: true,
    warnings,
    patternStl,
    ...(copeStl ? { copeStl } : {}),
    ...(dragStl ? { dragStl } : {}),
    ...(pinsStl ? { pinsStl } : {}),
    ...(rigStl ? { rigStl } : {}),
    summary: {
      method: opts.method,
      methodLabel,
      metalLabel: metal.label,
      shrinkPercent: metal.shrinkPercent,
      patternSizeMm: { x: gPartW, y: gPartD, z: gPartH },
      partSizeMm: { x: partW, y: partD, z: partH },
      partVolumeMm3,
      castWeightG,
      pourWeightG,
      gatingVolumeMm3,
      sprueDiaMm: opts.addGating ? sprueDia : 0,
      sprueHeightMm: opts.addGating ? (lostPla ? Math.round(lostPlaSprueHeightMm * 10) / 10 : sprueTop) : 0,
      copeDragHeightMm: !lostPla && opts.copeDragHeightMm > 0 ? opts.copeDragHeightMm : 0,
      riserDiaMm: opts.addGating && riserWanted ? riserDia : 0,
      gateAtMm: opts.addGating ? { x: gateAt.x, y: gateAt.y } : { x: 0, y: 0 },
      ...(opts.addGating ? { sprueAtSceneMm: [+(gateAt.x / grow + cx).toFixed(1), +(gateAt.y / grow + cy).toFixed(1)] as [number, number] } : {}),
      ...(!lostPla && opts.addGating && riserWanted ? { riserAtSceneMm: [+(riserStand.edge.x + cx).toFixed(1), +(riserStand.edge.y + cy).toFixed(1)] as [number, number] } : {}),
      ventsMm,
      unventedPockets,
      partingFromBaseMm: lostPla ? 0 : parting,
      partingWorldZ: (mnZ + parting) / 1000,
      draftDeg: bakedDraft || patternDraft,
      edgesMm: scene.castPrep?.edges ?? null,
      pourC: metal.pourC,
      undrawablePercent,
      flaskDiaMm,
      flaskHeightMm,
      investmentPowderG,
      investmentWaterG,
      patternPlasticG,
      ...(didSplitPattern ? { splitPattern: true } : {}),
      ...(!lostPla && opts.addGating
        ? { loosePins: loosePins.map((p) => ({ name: p.name, heightMm: Math.round(p.heightMm * 10) / 10, diaMm: Math.round(p.maxR * 20) / 10 })) }
        : {}),
      ...(pullDirection !== '+z' ? { pullDirection } : {}),
    },
  };
}

/**
 * Splits a closed triangle soup at Z = zCut into capped cope (z >= zCut, shifted
 * to Z = 0) and drag (z <= zCut, rotated 180° around X so its parting face sits
 * on Z = 0), plus a plated side-by-side layout.
 */
function splitSoupAtZ(tris: number[], zCut: number): { cope: number[]; drag: number[]; plated: number[] } {
  const EPS = 1e-6;
  const copeRaw: number[] = [];
  const dragRaw: number[] = [];
  const segs: Array<[number, number, number, number]> = [];

  const pushTri = (dst: number[], a: [number, number, number], b: [number, number, number], c: [number, number, number]) => {
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
    const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    if (nx * nx + ny * ny + nz * nz < 1e-14) return;
    dst.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
  };
  const lerp = (a: [number, number, number], b: [number, number, number], t: number): [number, number, number] => [
    a[0] + (b[0] - a[0]) * t,
    a[1] + (b[1] - a[1]) * t,
    zCut,
  ];

  for (let i = 0; i + 8 < tris.length; i += 9) {
    const pts: [number, number, number][] = [
      [tris[i], tris[i + 1], tris[i + 2]],
      [tris[i + 3], tris[i + 4], tris[i + 5]],
      [tris[i + 6], tris[i + 7], tris[i + 8]],
    ];
    const d = pts.map((p) => p[2] - zCut);
    // Coplanar triangles on zCut route by normal (downward -> cope bottom, upward -> drag top).
    if (Math.abs(d[0]) <= EPS && Math.abs(d[1]) <= EPS && Math.abs(d[2]) <= EPS) {
      const ux = pts[1][0] - pts[0][0], uy = pts[1][1] - pts[0][1];
      const vx = pts[2][0] - pts[0][0], vy = pts[2][1] - pts[0][1];
      const nz = ux * vy - uy * vx;
      pushTri(nz < 0 ? copeRaw : dragRaw, pts[0], pts[1], pts[2]);
      continue;
    }
    // Strict Simulation-of-Simplicity split: vertices with d >= 0 are above, d < 0 are below.
    // This ensures cylinder/riser rings sitting right on z = zCut still emit cut segments and get capped.
    const isAbove = [d[0] >= 0, d[1] >= 0, d[2] >= 0];
    const aboveCount = (isAbove[0] ? 1 : 0) + (isAbove[1] ? 1 : 0) + (isAbove[2] ? 1 : 0);
    if (aboveCount === 3) {
      pushTri(copeRaw, pts[0], pts[1], pts[2]);
      continue;
    }
    if (aboveCount === 0) {
      pushTri(dragRaw, pts[0], pts[1], pts[2]);
      continue;
    }
    const loneAbove = aboveCount === 1;
    let loneIdx = 0;
    for (let k = 0; k < 3; k++) {
      if (isAbove[k] === loneAbove) { loneIdx = k; break; }
    }
    const v0 = pts[loneIdx];
    const v1 = pts[(loneIdx + 1) % 3];
    const v2 = pts[(loneIdx + 2) % 3];
    const d0 = d[loneIdx], d1 = d[(loneIdx + 1) % 3], d2 = d[(loneIdx + 2) % 3];
    const p01 = Math.abs(d0 - d1) > 1e-12 ? lerp(v0, v1, d0 / (d0 - d1)) : [v1[0], v1[1], zCut] as [number, number, number];
    const p02 = Math.abs(d0 - d2) > 1e-12 ? lerp(v0, v2, d0 / (d0 - d2)) : [v2[0], v2[1], zCut] as [number, number, number];
    if (loneAbove) {
      pushTri(copeRaw, v0, p01, p02);
      pushTri(dragRaw, p01, v1, v2);
      pushTri(dragRaw, p01, v2, p02);
      // CCW directed segment on zCut (outer loops CCW, holes CW).
      if (Math.hypot(p02[0] - p01[0], p02[1] - p01[1]) > 1e-5) {
        segs.push([p01[0], p01[1], p02[0], p02[1]]);
      }
    } else {
      pushTri(dragRaw, v0, p01, p02);
      pushTri(copeRaw, p01, v1, v2);
      pushTri(copeRaw, p01, v2, p02);
      if (Math.hypot(p01[0] - p02[0], p01[1] - p02[1]) > 1e-5) {
        segs.push([p02[0], p02[1], p01[0], p01[1]]);
      }
    }
  }

  // Chain cut segments into closed 2D loops and triangulate caps.
  const keyOf = (x: number, y: number) => `${Math.round(x * 1e3)},${Math.round(y * 1e3)}`;
  const adj = new Map<string, number[]>();
  for (let i = 0; i < segs.length; i++) {
    const k = keyOf(segs[i][0], segs[i][1]);
    let list = adj.get(k);
    if (!list) adj.set(k, (list = []));
    list.push(i);
  }
  const used = new Uint8Array(segs.length);
  const loops: Array<Array<[number, number]>> = [];
  for (let i = 0; i < segs.length; i++) {
    if (used[i]) continue;
    const loop: Array<[number, number]> = [[segs[i][0], segs[i][1]]];
    used[i] = 1;
    let curX = segs[i][2], curY = segs[i][3];
    const startK = keyOf(segs[i][0], segs[i][1]);
    for (let guard = 0; guard < segs.length; guard++) {
      const k = keyOf(curX, curY);
      if (k === startK) break;
      loop.push([curX, curY]);
      const nextList = adj.get(k);
      let found = -1;
      if (nextList) {
        for (const ni of nextList) {
          if (!used[ni]) { found = ni; break; }
        }
      }
      if (found < 0) break;
      used[found] = 1;
      curX = segs[found][2];
      curY = segs[found][3];
    }
    if (loop.length >= 3) loops.push(loop);
  }

  const signedArea = (pts: Array<[number, number]>) => {
    let a = 0;
    for (let i = 0; i < pts.length; i++) {
      const [x0, y0] = pts[i], [x1, y1] = pts[(i + 1) % pts.length];
      a += x0 * y1 - x1 * y0;
    }
    return a * 0.5;
  };
  const pointInLoop = (p: [number, number], loop: Array<[number, number]>) => {
    let inside = false;
    for (let i = 0, j = loop.length - 1; i < loop.length; j = i++) {
      const xi = loop[i][0], yi = loop[i][1], xj = loop[j][0], yj = loop[j][1];
      if ((yi > p[1]) !== (yj > p[1]) && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  };
  const outers = loops.map((pts) => ({ pts, area: signedArea(pts) })).filter((l) => l.area > 1e-4);
  const holes = loops.map((pts) => ({ pts, area: signedArea(pts) })).filter((l) => l.area < -1e-4);
  // Assign each hole to the smallest-area enclosing outer loop (handles islands inside holes).
  const holesByOuter = new Map<number, Array<Array<[number, number]>>>();
  for (const h of holes) {
    let bestIdx = -1;
    let bestArea = Infinity;
    for (let oi = 0; oi < outers.length; oi++) {
      if (outers[oi].area < bestArea && pointInLoop(h.pts[0], outers[oi].pts)) {
        bestArea = outers[oi].area;
        bestIdx = oi;
      }
    }
    if (bestIdx >= 0) {
      let list = holesByOuter.get(bestIdx);
      if (!list) holesByOuter.set(bestIdx, (list = []));
      list.push(h.pts);
    }
  }
  for (let oi = 0; oi < outers.length; oi++) {
    const outer = outers[oi].pts;
    const myHoles = holesByOuter.get(oi) ?? [];
    const contour = outer.map(([x, y]) => new THREE.Vector2(x, y));
    const holeVecs = myHoles.map((h) => h.map(([x, y]) => new THREE.Vector2(x, y)));
    const allPts: Array<[number, number]> = [...outer, ...myHoles.flat()];
    const capTris = THREE.ShapeUtils.triangulateShape(contour, holeVecs);
    for (const [ia, ib, ic] of capTris) {
      const a = allPts[ia], b = allPts[ib], c = allPts[ic];
      // Drag cap faces +Z (CCW); cope cap faces -Z (CW).
      dragRaw.push(a[0], a[1], zCut, b[0], b[1], zCut, c[0], c[1], zCut);
      copeRaw.push(a[0], a[1], zCut, c[0], c[1], zCut, b[0], b[1], zCut);
    }
  }

  // Shift cope parting face to Z = 0; rotate drag 180° around X so its parting face sits on Z = 0.
  const cope: number[] = [];
  let copeMaxX = -Infinity;
  for (let i = 0; i + 2 < copeRaw.length; i += 3) {
    const x = copeRaw[i], y = copeRaw[i + 1], z = copeRaw[i + 2] - zCut;
    cope.push(x, y, z);
    if (x > copeMaxX) copeMaxX = x;
  }
  const drag: number[] = [];
  let dragMinX = Infinity;
  for (let i = 0; i + 2 < dragRaw.length; i += 3) {
    const x = dragRaw[i], y = -dragRaw[i + 1], z = zCut - dragRaw[i + 2];
    drag.push(x, y, z);
    if (x < dragMinX) dragMinX = x;
  }
  const shiftX = (Number.isFinite(copeMaxX) && Number.isFinite(dragMinX)) ? (copeMaxX - dragMinX + 15) : 0;
  const plated: number[] = [...cope];
  for (let i = 0; i + 2 < drag.length; i += 3) {
    plated.push(drag[i] + shiftX, drag[i + 1], drag[i + 2]);
  }
  return { cope, drag, plated };
}

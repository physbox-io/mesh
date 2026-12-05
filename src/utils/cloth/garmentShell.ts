/**
 * A garment modelled in 3D on a body form, every kind the same way: the
 * surface standing off the parts of the form it covers by the garment's
 * ease (formSdf: distance to the form; surfaceNets: the surface at that
 * distance), then cut open (neckline, hems, cuffs, waistband, armholes) and
 * cut up at its seams into panels, which garmentFlatten lays flat.
 *
 * What to cover, how far off, where to cut and where to seam all come as
 * data (garmentPlan): this reads it and knows no kind of garment. Round the
 * legs, a little ease follows each leg (trousers) and a lot joins them (a
 * skirt); growing toward the hem it flares; under the arm, a batwing; round
 * a foot, a sock; round the head, a hat.
 *
 * Z-up, metres, in the form's frame; +x the wearer's left, -y the front.
 */

import type { BodyFormMeasurements, ClothMaterial, GarmentDraft, GarmentPlane } from '../../types/cloth';
import { clothSpecProblems } from './clothValidate';
import { bodyFormGeoms, bodyFormSection, bodyLandmarks, formSkin } from './bodyForm';
import { DRAFT_ELBOW, ELBOW_ROOM, formLimbs, limbSections, type FormLimb, type LimbName, type LimbSectionAt } from './formLimbs';
import { reposeDraft } from './garmentRepose';
import { limbLoft } from './limbLoft';
import type { LimbPath } from './limbPath';
import type { PanelLengthen } from './garmentFlatten';
import { contourStep, edgeStep, findCrossings, regionStep, untangleMesh } from './clothUntangle';
import { clothMemoised } from './clothMemo';
import { closingSpan, exactMeshDistance, gridOver, isCreaseFree, meshSdfWithin, nearestSeededPacked, packTriangles, sampleGrid, sampleGridXYZ, sheetSeeds, spanAt, triangleNeighbours, type Grid, type NearestHit } from './formSdf';
import { fabricMaterial } from './clothMesh';
import { garmentSettings, sleeveCut } from './garments';
import { ontoField, surfaceNet } from './surfaceNets';
import { coarsenSurface, curvatureSize } from './surfaceCoarsen';
import { boundaryLoops, clipSurface, refineNear, collapseShortBoundaryEdges, compact, healFlatTriangles, insertPoint, splitAlong, splitPanels } from './garmentSurface';
import { dartSlit } from './garmentDarts';
import { mirrorShell } from './shellMirror';
import { assertShellStage, evaluateLineInvariant, evaluateSurfaceInvariant, verifyShellInvariants, vertexEdgeScale, type ShellInvariantsReport, type StageInvariantSnapshot } from './shellInvariants';
import { CAP_NEED, capEase } from './garmentFullness';
import { profileAt, turnRound } from './edgeProfile';
import { sculptDabs, sculptField } from './garmentSculpt';
import { sculptDarts } from './sculptDarts';
import { curveSlit, shellLines, surfaceCurve, trimOvershoot, type ResolvedGarmentCurve } from './garmentCurves';
import { resolveGarmentHeightRange, resolveGarmentPoint } from './garmentPoint';
import type { EdgeProfile } from '../../types/cloth';

/** The most a profile lengthens its edge anywhere (none below 0). */
const profileMax = (pr?: EdgeProfile) => (pr ? Math.max(0, ...pr.points.map((q) => q[1] ?? 0)) : 0);
import { cutInserts, garmentInserts, type ShellInsert } from './garmentInserts';
import { garmentPlan, matchesOnMask, restOff, type GarmentCut, type Part, type PartCover } from './garmentPlan';

export { boundaryLoops, splitPanels } from './garmentSurface';

export interface GarmentShell {
  /** Points of the fabric's middle surface. */
  points: number[][];
  /** Triangles, wound so their normals face away from the body. */
  tris: number[];
  /** Seams: chains of point indices, each run along the edges between them. `open`: cut and left open (a jacket's front), not sewn. */
  seams: { name: string; path: number[]; open?: boolean }[];
  /** Lines only marked on it (a drawn curve of kind `line`): named runs of its points, nothing cut along them. */
  marks?: { name: string; path: number[] }[];
  /** The surface split along its seams: each panel's triangles (indices into tris / 3) and the 3D direction that runs up (+v) its flat piece. */
  panels: { name: string; tris: number[]; upAxis?: number[] }[];
  /** Its open edges, each run named for the cut that made it: neckline, hem, waist, cuffL, armholeL, opening, top, end. */
  edges: { name: string; path: number[] }[];
  /** The same points as the garment is cut, where that differs from how it is modelled. What it is flattened from. */
  cut?: number[][];
  /** Round the form under each point, metres: what the garment's ease is added to there. */
  girth?: number[];
  /** The part of the form each point is nearest: skin, armL, legR, webL, ... */
  part?: string[];
  /** How far each point was let down from where it was cut to hang on the form, metres (garmentShell's hang). */
  hang?: number[];
  /** Cloth cut longer than the shell, by point (an elbow's ease): what its pieces are flattened with (flattenPanel's lengthen). */
  lengthen?: PanelLengthen;
  /** Each point's mirror image across the middle (x = 0), where the garment is the same either side (shellMirror): a point on the middle its own. */
  mirror?: number[];
  /** Pieces let into slits it was opened for (garmentInserts). */
  inserts?: ShellInsert[];
  /** Diagnostic warnings emitted during shell construction (e.g. curves that missed all panels or produced zero split edges). */
  warnings?: string[];
  /** True when the shell was drafted at `DRAFT_ELBOW` (15°) and needs kinematic elbow bending in `ClothSim`. */
  draftedAtElbow?: boolean;
  /** Geometric, topological, surface, line, mirror, and crossing invariant report (populated when options.checkInvariants is true). */
  invariants?: ShellInvariantsReport;
}


/** The grid's spacing at most: about the size of a triangle of a garment round the body. */
const H_MAX = 0.025;
/** How far past a limb and its cover the line a sleeve or leg is modelled round turns at a joint: about a triangle, whatever the grid. */
const TURN_PAD = 0.025;
/** And at least, round the thinnest limb (a foot, a hand). */
const H_MIN = 0.0075;
/** How near the floor (the form stands on z = 0) cloth lies. */
const FLOOR = 0.006;
/** Over how much of a limb from its root (at a 1.75 m figure) a point is carried from where it is onto the limb's drafted line. */
const DRAFT_BLEND = 0.08;
/** Over this, where parts' distances are within it of each other, their ease blends (an armpit). */
const BLEND = 0.02;
/** How far off a part its distance is worked exactly, metres, at most: past it, swept out from what is (see meshSdf). */
const EXACT_REACH = 0.1;
/** Parts read exactly where they weigh in: within this of the nearest (past it, a millimetre off moves the blend by hundredths). */
const EXACT_WEIGH = 0.04;
/** How much nearer the closing (closeSdf) reads a part before it is taken as a hollow spanned, metres; wholly by the second. Under it, what its first-order sweep is out by (seen up to 2.7 mm). */
const SPAN_NOISE = [0.003, 0.006] as const;
/** A second cut nearer a point than this many of an edge's lengths, the triangles there are made finer (refineNear reads against one length). */
const STRIP_REACH = 1;
/** What a closing's span takes off a distance: none under SPAN_NOISE, all of it past, smoothly between. */
const spanned = (dv: number) => { if (dv <= SPAN_NOISE[0]) return 0; const t = Math.min(1, (dv - SPAN_NOISE[0]) / (SPAN_NOISE[1] - SPAN_NOISE[0])); return t * t * (3 - 2 * t) * dv; };
/** Past this a part's ease no longer blends with a nearer one's (its weight under 1e-3). */
const BLEND_REACH = 7 * BLEND;
/**
 * Cloth spans a hollow in the form (between two muscles, the small of the
 * back, the crook of an arm) unless it can stretch down into it: the widest
 * ball whose dip a woven cloth spans, metres. A fabric with give follows the
 * form further in, by its give over HUG_GIVE (spandex at 60% follows it all).
 */
const BRIDGE = 0.04;
const HUG_GIVE = 0.4;
/**
 * How far past a joint's turn (its reach along the limb), in cloth radii, a
 * sleeve's points have faded from carried round the cloth's turn (within a
 * radius of the joint) to carried with the form's own line. Measured on a woven jacket's one-piece sleeve at 130
 * degrees, its outline against the draft pose's: half a radius 0.77%, one
 * 0.99%, two 1.22%.
 */
const TURN_FADE = 0.5;

/** How far, metres, a garment's cuts, hang, sculpting and surface off the form may differ between a point and its mirror image for it to be the same either side. */
const SAME_SIDES = 5e-4;
/**
 * And how far its surface may, read exactly (fieldPoint): the form's own mesh
 * is not triangulated the same either side, and read exactly a UK 12 form's
 * skin lies 0.39 mm nearer at one side's waist than at the other's (brute
 * force agrees), a t-shirt's surface up to 0.62 mm, a male jacket's 0.32 mm.
 */
const SAME_SURFACE = 2e-3;
/** Shell area, m^2, past which low-curvature regions coarsen toward cloth spacing. */
const COARSEN_FROM_M2 = 4;
/** Within this distance (metres) of a covered body part, sweeping shells stay at grid spacing `H` so triangles draping onto tight joints (e.g. bent knees) do not coarsen into long chords that cut through the body. */
const COARSEN_BODY_CLEAR = 0.1;

export interface GarmentShellOptions {
  /** The grid's cell at most, metres (default H_MAX): finer to check what the shell converges to. */
  maxCell?: number;
  /** When true, evaluate exact surface, line, mirror, topology, crossing, and stage invariants and attach shell.invariants. */
  checkInvariants?: boolean;
}

/**
 * `fabric` is the garment's fabric as it is cut, its overrides applied (what
 * gives and eases decides its darts, cap and elbow ease); unset, its draft's.
 * `sceneFabrics` names the scene's own fabrics the draft may use.
 */
export function garmentShell(draft: GarmentDraft, form: BodyFormMeasurements, layer = 0, fabric?: Pick<ClothMaterial, 'give' | 'easeIn'>, sceneFabrics: readonly string[] = [], options: GarmentShellOptions = {}): GarmentShell {
  // Pure, so kept by the memo when one is set (clothMemo).
  return clothMemoised('garmentShell', [draft, form, layer, fabric ?? null, sceneFabrics, options], () => modelShell(draft, form, layer, fabric, sceneFabrics, options));
}

function modelShell(draft: GarmentDraft, form: BodyFormMeasurements, layer: number, fabric: Pick<ClothMaterial, 'give' | 'easeIn'> | undefined, sceneFabrics: readonly string[], options: GarmentShellOptions): GarmentShell {
  const hMax = options.maxCell ?? H_MAX;
  // An unknown kind modelled to nothing, and an unknown fabric read its numbers off undefined.
  const problems = clothSpecProblems({ garment: draft }, 'cloth', sceneFabrics);
  if (problems.length) throw new Error(problems.join(' '));
  const fab = fabric ?? fabricMaterial(garmentSettings(draft).material);
  const plan = garmentPlan(draft, form, layer, fab);
  // Draft sleeves at DRAFT_ELBOW (15°) whenever the form's elbow is bent away
  // from it and a sleeve actually reaches the elbow bend zone: points === cut
  // on arms (0% miter swallow, 0.0% pattern drift), and ClothSim kinematically
  // bends the articulated arm colliders to form.elbowBend. Short sleeves that
  // stop above the elbow bend stay on the posed form with no kinematic bend.
  const elbowBendStart = form.armLength * 0.55 - 0.08 * (form.height / 1.75);
  const reachesElbow = plan.covers.some((c) => (c.part === 'armL' || c.part === 'armR') && (!c.taper || c.taper.len > elbowBendStart));
  if (Math.abs(form.elbowBend - DRAFT_ELBOW) > 1 && reachesElbow) {
    const draftForm: BodyFormMeasurements = { ...form, elbowBend: DRAFT_ELBOW };
    const draftedDraft = reposeDraft(draft, form, draftForm);
    return { ...modelShell(draftedDraft, draftForm, layer, fabric, sceneFabrics, options), draftedAtElbow: true };
  }
  const L = bodyLandmarks(form);
  const rawLimbs = formLimbs(form);
  const covers = new Map<Part, PartCover>(plan.covers.map((c) => [c.part, c]));
  const limbs = { ...rawLimbs };
  const maxSculptOut = Math.max(0, ...(draft.sculpt ?? []).map((s) => s.amount));
  for (const c of plan.covers) {
    if (c.part === 'skin' || c.part === 'webL' || c.part === 'webR') continue;
    const l = rawLimbs[c.part];
    if (l.path.joints.some((j) => j.bend > 0)) {
      limbs[c.part] = { ...l, path: l.path.refillet(l.path.joints.map((j) => { const sec = l.section(j.at); return Math.max(sec.w, sec.h) + c.off + maxSculptOut + TURN_PAD; })) };
    }
  }
  // The plan measures along the form's own limbs; carry its distances onto
  // the rounder lines the shell follows (past a bent elbow the two differ by
  // a centimetre or more, and a sleeve ended short of its length).
  const onShellLimb = (limb: LimbName, sAlong: number) => (limbs[limb] === rawLimbs[limb] ? sAlong : limbs[limb].path.closest(rawLimbs[limb].path.at(sAlong), limbs[limb].length + 0.2).s);
  for (const c of plan.cuts) if (c.kind === 'limbEnd' || c.kind === 'limbStart') c.s = onShellLimb(c.limb, c.s);
  for (const sm of plan.seams) if (sm.kind === 'limbRing' || sm.kind === 'limbDart') sm.s = onShellLimb(sm.limb, sm.s);
  for (const c of plan.covers) {
    const limb = c.web ? c.web.limb : (c.part === 'skin' || c.part === 'webL' || c.part === 'webR' ? null : c.part);
    if (!limb) continue;
    if (c.taper) c.taper.len = onShellLimb(limb, c.taper.len);
  }
  const parts = plan.covers.map((c) => c.part);
  const limbOf = (part: Part): FormLimb | null => (part === 'skin' || part === 'webL' || part === 'webR' ? null : limbs[part]);
  const alongLimb = (part: Part, p: number[]) => { const limb = limbOf(part); return limb ? limb.path.closest(p, limb.length + 0.2).s : 0; };
  // The grid fine enough that the thinnest limb the garment covers, stood off
  // by its ease, is a few cells across: at a body's spacing a foot was a cell
  // across, and a sock came out a centimetre inside it.
  let across = Infinity;
  for (const c of plan.covers) {
    const limb = limbOf(c.part);
    if (!limb) continue;
    let s0 = 0, s1 = limb.length, zMin = -Infinity;
    for (const ct of plan.cuts) {
      if (ct.kind === 'limbStart' && ct.limb === limb.name) s0 = Math.max(s0, ct.s - profileMax(ct.profile));
      if (ct.kind === 'limbEnd' && ct.limb === limb.name) s1 = Math.min(s1, ct.s);
      if (ct.kind === 'hem' && ct.on.includes(c.part)) zMin = Math.max(zMin, ct.z - ct.train - profileMax(ct.profile));
    }
    for (let k = 0; k <= 24; k++) {
      const sec = limb.section(s0 + ((s1 - s0) * k) / 24);
      if (sec.c[2] < zMin) continue;
      across = Math.min(across, Math.min(sec.w, sec.h) + c.off);
    }
    across = Math.min(across, Math.max(0.02, s1 - s0));
  }
  let H = Math.min(hMax, Math.max(Math.min(H_MIN, hMax), across / 2));
  // The silhouette as sculpted: stand-off added round points, any shape.
  const sculpt = sculptField(draft.sculpt, form);
  const sculptReach = 1.25 * sculpt.most;


  // The middle of the body front to back at a height, to a tenth of a
  // millimetre: asked of every cell of the grid, and a section is slow.
  const centres = new Map<number, number>();
  const centreY = (z: number) => {
    const key = Math.round(Math.min(L.hpsZ, Math.max(L.hipZ, z)) * 1e4);
    let cy = centres.get(key);
    if (cy === undefined) { cy = bodyFormSection(form, key / 1e4).centreY; centres.set(key, cy); }
    return cy;
  };

  // ---- How far off each part, at a point.
  const flareAt = (c: PartCover, z: number) => (c.flare ? c.flare.add * Math.max(0, (c.flare.z0 - z) / Math.max(1e-3, c.flare.z0 - c.flare.z1)) : 0);
  // Along a limb (a trouser leg): by how far down it, to the hem and no
  // further (a point by the foot is nearest the line into the foot, and
  // carried on there, the front of a bell bulged over the instep).
  // Told on the form's own line, not the rounder one the shell follows: that
  // one turns into the foot well above the ankle, and a bell's front, flared
  // round it, bulged forward over the instep.
  const flareAlongAt = (c: PartCover, p: number[]) => {
    const f = c.flareAlong, raw = f && c.part !== 'skin' && c.part !== 'webL' && c.part !== 'webR' ? rawLimbs[c.part] : null;
    if (!f || !raw) return 0;
    return f.add * Math.min(1, Math.max(0, (raw.path.closest(p, f.s1).s - f.s0) / Math.max(1e-3, f.s1 - f.s0)));
  };
  const partOff = (c: PartCover, p: number[], flare = true): number => {
    let v = c.off + (flare ? flareAt(c, p[2]) + flareAlongAt(c, p) : 0);
    if (c.snug) {
      const dz = Math.max(0, c.snug.z - p[2]);
      const cy = c.snug.r !== undefined ? centreY(p[2]) : 0;
      const dr = c.snug.r !== undefined ? Math.max(0, Math.hypot(p[0], p[1] - cy) - c.snug.r) : 0;
      const u = Math.min(1, Math.hypot(dz, dr) / c.snug.over);
      const t = u * u * (3 - 2 * u);
      v = c.snug.off + (v - c.snug.off) * t;
    }
    // Full at the root, easing to the end.
    if (c.taper) v += (c.taper.end - c.off) * Math.min(1, alongLimb(c.web ? c.web.limb : c.part, p) / c.taper.len);
    return v;
  };

  // The most a flare along a limb stands it off.
  const flareAlongMost = (c: PartCover) => {
    const f = c.flareAlong, limb = limbOf(c.part);
    return f && limb ? f.add : 0;
  };

  // ---- The parts' surfaces, as signed distance on a grid round what it covers.
  const meshes: Record<string, { points: number[][]; tris: number[] }> = {};
  for (const g of bodyFormGeoms(form, 'form')) {
    if (g.type !== 'mesh' || !g.vertices || !g.faces) continue;
    const raw = g.name.replace(/^form_/, ''), name = raw === 'headSkin' ? 'head' : raw;
    const pts: number[][] = [];
    for (let i = 0; i < g.vertices.length; i += 3) pts.push([g.vertices[i], -g.vertices[i + 2], g.vertices[i + 1]]);
    meshes[name] = { points: pts, tris: Array.from(g.faces) };
  }
  const skin = covers.get('skin');
  if (skin) meshes.skin = formSkin(form, skin.skin?.hangFrom, skin.skin?.downTo, skin.skin?.hangTo);
  // Visual arm meshes stop at the palm (with separate lofted fingers); a tube/mitten
  // draped over an arm up to the fingertips uses the full arm+hand envelope.
  const overArm = garmentSettings(draft).over;
  if (overArm === 'armL' || overArm === 'armR') {
    const limb = rawLimbs[overArm];
    const lofted = limbLoft(limbSections(limb, 0.008), [0, 1, 0], { end: limb.endCap, capRings: 6 });
    const pts: number[][] = [];
    for (let i = 0; i < lofted.vertices.length; i += 3) pts.push([lofted.vertices[i], -lofted.vertices[i + 2], lofted.vertices[i + 1]]);
    meshes[overArm] = { points: pts, tris: lofted.faces };
  }
  for (const c of plan.covers) if (c.web) meshes[c.part] = webSheet(rawLimbs[c.web.limb], c.web.along, c.web.depth, (z) => { const sec = bodyFormSection(form, z); return [Math.sign(rawLimbs[c.web!.limb].path.at(0)[0]) * sec.radii[rawLimbs[c.web!.limb].path.at(0)[0] > 0 ? 0 : sec.radii.length / 2], sec.centreY, z]; });
  // Each part's box: the part, out as far as the cloth stands off it (more
  // at a flared hem, less above it) and its ease blends with its
  // neighbours'; down to the lowest cut that ends it (what lies on the floor
  // included). The grid is the boxes together.
  const lowestOn = (part: Part) => plan.cuts.reduce((z, c) => (c.kind === 'hem' && (!c.on || c.on.includes(part)) ? Math.min(z, c.z - c.train - profileMax(c.profile)) : z), Infinity);
  let reach = 0;
  const boxes = new Map<Part, { lo: number[]; hi: number[]; band: number }>();
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (const c of plan.covers) {
    const bl = [Infinity, Infinity, Infinity], bh = [-Infinity, -Infinity, -Infinity];
    for (const p of meshes[c.part].points) for (let a = 0; a < 3; a++) { bl[a] = Math.min(bl[a], p[a]); bh[a] = Math.max(bh[a], p[a]); }
    const hem = lowestOn(c.part), base = Math.max(c.off, c.snug?.off ?? 0) + (c.taper ? Math.max(0, c.taper.end - c.off) : 0) + flareAlongMost(c) + sculptReach;
    const down = base + flareAt(c, Math.min(hem, bl[2])) + 3 * H, up = base + flareAt(c, bh[2]) + 3 * H;
    reach = Math.max(reach, down);
    // Every part whole inside its box: inside and out are told by flooding in
    // from its edge, and a part cut off by the edge let the flood inside it
    // (a second surface grew inside the body).
    const box = {
      lo: [bl[0] - down - BLEND_REACH, bl[1] - down - BLEND_REACH, Math.min(bl[2] - 3 * H, Math.max(bl[2] - down - BLEND_REACH, hem < Infinity ? hem - 2 * H : -Infinity))],
      hi: [bh[0] + down + BLEND_REACH, bh[1] + down + BLEND_REACH, bh[2] + up + BLEND_REACH],
      // Read exactly as far as the cloth stands off it (and the crease where it meets the next part), to a limit.
      band: Math.min(EXACT_REACH, base + flareAt(c, Math.min(hem, bl[2])) + BLEND),
    };
    boxes.set(c.part, box);
    for (let a = 0; a < 3; a++) { lo[a] = Math.min(lo[a], box.lo[a]); hi[a] = Math.max(hi[a], box.hi[a]); }
  }
  // Symmetric about the middle, as the form is.
  const halfX = Math.max(-lo[0], hi[0]);
  lo[0] = -halfX; hi[0] = halfX;
  // Bound total voxel count on full-span flared/trained garments (e.g. ballgown)
  // while keeping wrists/cuffs several cells across.
  const gridVol = Math.max(0, (hi[0] - lo[0]) * (hi[1] - lo[1]) * (hi[2] - lo[2]));
  if (gridVol > 1_800_000 * H * H * H) H = Math.min(hMax, Math.cbrt(gridVol / 1_800_000));
  const grid = gridOver(lo, hi, H);
  const sdf = new Map<Part, Float32Array>();
  // Each part as the cloth meets it: its hollows spanned as far as the fabric
  // cannot stretch into them. Part by part, so the gap between an arm and the
  // side it hangs by stays open.
  const bridge = BRIDGE * Math.max(0, 1 - fab.give / HUG_GIVE);
  const nearTri = new Map<Part, Int32Array>(), triNbrs = new Map<Part, Int32Array[]>(), closings = new Map<Part, { grid: Grid; span: Float32Array }>();
  for (const part of parts) {
    const out: { near?: Int32Array } = {};
    // Its distance as the mesh is; then the hollows it spans taken off, worked
    // on a grid of their own (closingSpan), the same at any grid this one is.
    const d = meshSdfWithin(grid, meshes[part].points, meshes[part].tris, boxes.get(part)!.lo, boxes.get(part)!.hi, 0, boxes.get(part)!.band, out);
    const cl = closingSpan(meshes[part].points, meshes[part].tris, bridge, boxes.get(part)!);
    if (cl) {
      closings.set(part, cl);
      const [gx, gy, gz] = grid.dims, cg = cl.grid, invH = 1 / H;
      const i0 = Math.max(0, Math.floor((cg.min[0] - grid.min[0]) * invH));
      const i1 = Math.min(gx - 1, Math.ceil((cg.min[0] + (cg.dims[0] - 1) * cg.h - grid.min[0]) * invH));
      const j0 = Math.max(0, Math.floor((cg.min[1] - grid.min[1]) * invH));
      const j1 = Math.min(gy - 1, Math.ceil((cg.min[1] + (cg.dims[1] - 1) * cg.h - grid.min[1]) * invH));
      const k0 = Math.max(0, Math.floor((cg.min[2] - grid.min[2]) * invH));
      const k1 = Math.min(gz - 1, Math.ceil((cg.min[2] + (cg.dims[2] - 1) * cg.h - grid.min[2]) * invH));
      const gyGx = gx * gy;
      for (let k = k0; k <= k1; k++) {
        const pz = grid.min[2] + k * H, kOff = k * gyGx;
        for (let j = j0; j <= j1; j++) {
          const py = grid.min[1] + j * H, jkOff = kOff + j * gx;
          for (let i = i0; i <= i1; i++) {
            const q = jkOff + i;
            if (d[q] <= 0) continue;
            const v = spanned(spanAt(cl, grid.min[0] + i * H, py, pz));
            if (v > 0) d[q] -= v;
          }
        }
      }
    }
    sdf.set(part, d);
    nearTri.set(part, out.near!);
    triNbrs.set(part, triangleNeighbours(meshes[part].points.length, meshes[part].tris));
  }
  // A limb flared along its length (a trouser leg) stands off its tube, not
  // what lies past its hem; likewise a limb cut short at `limbEnd` (a short
  // sleeve) must not fuse its uncovered forearm/wrist hanging beside the hip
  // into the body's surface (leaving a ~3 H skirt past the cut so `clipSurface`
  // still slices the open tube cleanly).
  const limbCapS = new Map<Part, number>();
  for (const c of plan.covers) {
    if (c.flareAlong) limbCapS.set(c.part, c.flareAlong.s1);
    else if (c.part !== 'skin' && c.part !== 'webL' && c.part !== 'webR') {
      for (const ct of plan.cuts) {
        if (ct.kind === 'limbEnd' && ct.limb === c.part) {
          const cap = ct.s + profileMax(ct.profile) + 3 * H;
          if (cap < rawLimbs[c.part].length) limbCapS.set(c.part, Math.max(limbCapS.get(c.part) ?? -Infinity, cap));
        }
      }
    }
  }
  const flareTube = (c: PartCover, q: number[]): number => {
    const f = c.flareAlong, sEnd = limbCapS.get(c.part);
    const limb = c.part !== 'skin' && c.part !== 'webL' && c.part !== 'webR' ? rawLimbs[c.part] : null;
    if (sEnd === undefined || !limb) return -Infinity;
    const cl = limb.path.closest(q, sEnd);
    if (f ? cl.s <= f.s0 : cl.s < sEnd - 1e-6) return -Infinity;
    const sec = limb.section(cl.s), v = [q[0] - sec.c[0], q[1] - sec.c[1], q[2] - sec.c[2]];
    const a = v[0] * sec.side[0] + v[1] * sec.side[1] + v[2] * sec.side[2], b = v[0] * sec.up[0] + v[1] * sec.up[1] + v[2] * sec.up[2];
    const ax = v[0] - a * sec.side[0] - b * sec.up[0], ay = v[1] - a * sec.side[1] - b * sec.up[1], az = v[2] - a * sec.side[2] - b * sec.up[2];
    // Round the ellipse in its plane, and on along the line past the cut's section.
    const r = Math.hypot(a / sec.w, b / sec.h), round = Math.hypot(a, b) * (1 - 1 / Math.max(r, 1e-9));
    return Math.hypot(Math.max(0, round), Math.hypot(ax, ay, az)) * (round < 0 ? 0 : 1) + (round < 0 ? round : 0);
  };
  for (const c of plan.covers) {
    const d = sdf.get(c.part), box = boxes.get(c.part);
    if (!limbCapS.has(c.part) || !d || !box) continue;
    const [nx, ny] = grid.dims, h = grid.h, lo = box.lo, hiB = box.hi;
    const i0 = Math.max(0, Math.floor((lo[0] - grid.min[0]) / h)), i1 = Math.min(nx - 1, Math.ceil((hiB[0] - grid.min[0]) / h));
    const j0 = Math.max(0, Math.floor((lo[1] - grid.min[1]) / h)), j1 = Math.min(ny - 1, Math.ceil((hiB[1] - grid.min[1]) / h));
    const k0 = Math.max(0, Math.floor((lo[2] - grid.min[2]) / h)), k1 = Math.min(grid.dims[2] - 1, Math.ceil((hiB[2] - grid.min[2]) / h));
    const q = [0, 0, 0];
    for (let k = k0; k <= k1; k++) for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
      const idx = (k * ny + j) * nx + i;
      if (d[idx] > reach + BLEND_REACH) continue;
      q[0] = grid.min[0] + i * h; q[1] = grid.min[1] + j * h; q[2] = grid.min[2] + k * h;
      const tube = flareTube(c, q);
      if (tube > d[idx]) d[idx] = tube;
    }
  }

  // ---- Which part a point is nearest.
  const nearest = (p: number[]) => {
    let best: Part = parts[0], bd = Infinity;
    for (const part of parts) { const v = sampleGrid(grid, sdf.get(part)!, p); if (v < bd) { bd = v; best = part; } }
    return best;
  };
  const on = (list: Part[] | undefined, p: number[]) => !list || list.includes(nearest(p));

  // ---- Where a point over a posed leg would be with that leg hung straight
  // from the hip (FormLimb.straight): the same distance along it, the same
  // offset round it. The plan's heights and planes (a hem, the side seams'
  // front and back) are drawn on the form standing, so a trouser leg is cut
  // as it hangs and worn as the leg is posed; anywhere else, the point itself.
  const posedLegs = new Map<Part, FormLimb>();
  for (const part of parts) { const l = part === 'legL' || part === 'legR' ? rawLimbs[part] : undefined; if (l?.straight && l.straight !== l.path) posedLegs.set(part, l); }
  // Every limb's line as drafted (FormLimb.straight: an arm at its natural bend, a leg
  // hung straight), where the pose bends it otherwise: what the pieces are cut on.
  const draftedLimbs = new Map<Part, FormLimb>();
  for (const part of parts) { const l = part === 'skin' || part === 'webL' || part === 'webR' ? undefined : rawLimbs[part]; if (l?.straight && l.straight !== l.path) draftedLimbs.set(part, l); }
  const frameAt = (path: LimbPath, s: number) => {
    const t = path.tangent(s), k = t[0], side = [1 - k * t[0], -k * t[1], -k * t[2]], l = Math.hypot(side[0], side[1], side[2]) || 1;
    const sd = side.map((v) => v / l);
    return { t, sd, up: [t[1] * sd[2] - t[2] * sd[1], t[2] * sd[0] - t[0] * sd[2], t[0] * sd[1] - t[1] * sd[0]] };
  };
  const straightOn = (l: FormLimb, p: number[]) => {
    const cl = l.path.closest(p, l.length + 0.2), a = frameAt(l.path, cl.s), b = frameAt(l.straight!, cl.s), c = l.straight!.at(cl.s);
    const v = [p[0] - cl.p[0], p[1] - cl.p[1], p[2] - cl.p[2]];
    const u = [a.sd, a.up, a.t].map((e) => e[0] * v[0] + e[1] * v[1] + e[2] * v[2]);
    return [0, 1, 2].map((q) => c[q] + b.sd[q] * u[0] + b.up[q] * u[1] + b.t[q] * u[2]);
  };
  const straightened = (p: number[]) => { if (!posedLegs.size) return p; const l = posedLegs.get(nearest(p)); return l ? straightOn(l, p) : p; };

  // ---- The garment's surface: where the distance to what it covers is its ease.
  const rest = restOff(layer);
  /**
   * Where two parts meet (an armpit, a groin), the hollow between them
   * spanned as one part's own hollows are (`bridge`: a woven spans a 40 mm
   * ball's dip, a knit follows further in): the two parts closed together by
   * that ball where they meet, each read as the plane it is there (its
   * distance and the way it grows). In the crease the ball rests on both, and
   * a point in the wedge it spans between them is that much nearer the cloth;
   * where two parts meet nearly flat (a shoulder's top) the wedge is a sliver
   * and nothing changes. Not a closing of the two meshes together: that
   * closes the gap between an arm and the side it hangs by into a web however
   * far down it runs, where a ball resting on both planes of a gap facing each
   * other has no wedge to fill. Read sharp, the armhole lay in the crease
   * between arm and side, its underarm 2 cm higher than the cloth spans it and
   * its sleeve cap too shallow for the armhole it is eased into.
   */
  const gradH = 0.5 * H;
  // `own`: read on that part's surface (as fieldPoint's `only`), bridged to the others it meets.
  const bridged = (d: ArrayLike<number>, hung: number, x: number, y: number, z: number, own = -1) => {
    if (own >= 0) hung = d[own];
    if (bridge <= 0 || hung >= bridge) return hung;
    let near = own;
    if (near < 0) for (let ci = 0; ci < nCovers; ci++) if (d[ci] === hung) { near = ci; break; }
    let out = hung;
    let hasN1 = false, n1Ok = false, n1x = 0, n1y = 0, n1z = 0;
    for (let ci = 0; ci < nCovers; ci++) {
      if (ci === near || d[ci] - hung >= bridge) continue;
      if (!hasN1) {
        hasN1 = true;
        const g1 = partSdfs[near];
        const vx = sampleGridXYZ(grid, g1, x + gradH, y, z) - sampleGridXYZ(grid, g1, x - gradH, y, z);
        const vy = sampleGridXYZ(grid, g1, x, y + gradH, z) - sampleGridXYZ(grid, g1, x, y - gradH, z);
        const vz = sampleGridXYZ(grid, g1, x, y, z + gradH) - sampleGridXYZ(grid, g1, x, y, z - gradH);
        const l = Math.hypot(vx, vy, vz);
        if (l > 1e-9) { const inv = 1 / l; n1x = vx * inv; n1y = vy * inv; n1z = vz * inv; n1Ok = true; }
      }
      if (!n1Ok) continue;
      const g2 = partSdfs[ci];
      const vx2 = sampleGridXYZ(grid, g2, x + gradH, y, z) - sampleGridXYZ(grid, g2, x - gradH, y, z);
      const vy2 = sampleGridXYZ(grid, g2, x, y + gradH, z) - sampleGridXYZ(grid, g2, x, y - gradH, z);
      const vz2 = sampleGridXYZ(grid, g2, x, y, z + gradH) - sampleGridXYZ(grid, g2, x, y, z - gradH);
      const l2 = Math.hypot(vx2, vy2, vz2);
      if (l2 <= 1e-9) continue;
      const inv2 = 1 / l2;
      const c = n1x * vx2 * inv2 + n1y * vy2 * inv2 + n1z * vz2 * inv2, det = 1 - c * c;
      if (det < 1e-4) continue;
      // From the ball's centre (a and b both the bridge): in the wedge between
      // the planes' inward normals, the ball's edge is the closed surface.
      const va = hung - bridge, vb = d[ci] - bridge;
      const al = (-va + c * vb) / det, be = (-vb + c * va) / det;
      if (al < 0 || be < 0) continue;
      const len = Math.sqrt(Math.max(0, (va * va + vb * vb - 2 * c * va * vb) / det));
      // Only over the join itself: within a bridge of where the two parts
      // meet (their planes' line), fading out by twice it. Two tubes sewn
      // together there, apart below: the cloth spans the join, and a hollow
      // running on past it between them (an arm hanging by the side, a
      // narrow V that a ball rests far down) stays open.
      const apex = Math.sqrt(Math.max(0, (hung * hung + d[ci] * d[ci] - 2 * c * hung * d[ci]) / det));
      const t = Math.min(1, Math.max(0, (2 * bridge - apex) / bridge)), w = t * t * (3 - 2 * t);
      if (w > 0) out = Math.min(out, hung - (hung - Math.min(hung, bridge - len)) * w);
    }
    return out;
  };
  const legsApart = covers.has('legL') && covers.has('legR');
  const crotchTop = legsApart ? L.crotchZ - Math.max(covers.get('legL')!.off, covers.get('legR')!.off) : -Infinity;
  /**
   * Outside the cloth (positive) in the gap between two legs: `rest` either
   * side of the middle well below the crotch, closing smoothly to nothing at
   * it. Square-topped, the gap was narrower than a cell; its top was read in
   * the middle of the gap (where the middle's own line is) as level with
   * nothing above it, and the crotch's points there were never lifted to it.
   */
  const apart = (x: number, z: number) => rest * (1 - Math.exp((z - crotchTop) / rest)) - Math.abs(x);
  const field = new Float32Array(grid.dims[0] * grid.dims[1] * grid.dims[2]);
  const sinkGrid = new Float32Array(field.length);
  const [nx, ny, nz] = grid.dims;
  const nCovers = plan.covers.length;
  const partSdfs = plan.covers.map((c) => sdf.get(c.part)!);
  // Precompute height-dependent stand-off upper bound per z-slice so far-field voxels
  // (e.g. wide flare padding around the upper torso/arms) skip blend/sink/sampleGrid work.
  // Include maxSink because lifting up = (x, y, z + sink) can reduce SDF by up to maxSink.
  const maxSink = plan.covers.reduce((m, c) => Math.max(m, Math.max(c.off, c.snug?.off ?? 0) + (c.taper ? Math.max(0, c.taper.end - c.off) : 0) - rest), 0);
  const reachByK = new Float64Array(nz);
  for (let k = 0; k < nz; k++) {
    const z = grid.min[2] + k * H;
    let rMax = 0;
    for (const c of plan.covers) {
      const base = Math.max(c.off, c.snug?.off ?? 0) + (c.taper ? Math.max(0, c.taper.end - c.off) : 0) + flareAlongMost(c) + sculptReach;
      rMax = Math.max(rMax, base + Math.max(flareAt(c, z), flareAt(c, z + maxSink)));
    }
    reachByK[k] = rMax + maxSink + 2 * H;
  }
  const weights = new Float64Array(nCovers);
  const dArr = new Float64Array(nCovers);
  const coverZDep = new Uint8Array(nCovers);
  const coverConstSink = new Float64Array(nCovers);
  for (let ci = 0; ci < nCovers; ci++) {
    const cov = plan.covers[ci];
    coverZDep[ci] = cov.snug || cov.taper ? 1 : 0;
    coverConstSink[ci] = Math.max(0, cov.off - rest);
  }
  const invBlend = 1 / BLEND;
  const p = [0, 0, 0], at = [0, 0, 0], up = [0, 0, 0];
  let idx = 0;
  for (let k = 0; k < nz; k++) {
    const zk = grid.min[2] + k * H, rk = reachByK[k];
    for (let j = 0; j < ny; j++) {
      const yj = grid.min[1] + j * H;
      for (let i = 0; i < nx; i++, idx++) {
        let dmin = Infinity;
        for (let ci = 0; ci < nCovers; ci++) {
          const v = partSdfs[ci][idx];
          dArr[ci] = v;
          if (v < dmin) dmin = v;
        }
        if (dmin > rk) { field[idx] = dmin; continue; }
        const px = grid.min[0] + i * H;
        p[0] = px; p[1] = yj; p[2] = zk;
        let w0 = 0, anyZDep = 0, constSinkSum = 0;
        for (let ci = 0; ci < nCovers; ci++) {
          const dd = dArr[ci] - dmin;
          if (dd > BLEND_REACH) { weights[ci] = 0; continue; }
          const w = Math.exp(-dd * invBlend);
          if (w < 1e-3) { weights[ci] = 0; continue; }
          weights[ci] = w;
          w0 += w;
          if (coverZDep[ci]) anyZDep = 1;
          else constSinkSum += w * coverConstSink[ci];
        }
        let sink = 0;
        if (!anyZDep) {
          sink = constSinkSum / w0;
        } else {
          at[0] = px; at[1] = yj;
          for (let it = 0; it < 3; it++) {
            at[2] = zk + sink;
            let next = constSinkSum;
            for (let ci = 0; ci < nCovers; ci++) {
              if (weights[ci] && coverZDep[ci]) next += weights[ci] * Math.max(0, partOff(plan.covers[ci], at, false) - rest);
            }
            sink = next / w0;
          }
        }
        sinkGrid[idx] = sink;
        // The surface as the form has it, at the height it hangs from: each
        // part's distance and stand-off (a flare by height, a snug band) read there.
        const zUp = zk + sink;
        up[0] = px; up[1] = yj; up[2] = zUp;
        let hung: number, wsum = 0, esum = 0;
        if (sink > 0) {
          hung = Infinity;
          for (let ci = 0; ci < nCovers; ci++) {
            const v = sampleGridXYZ(grid, partSdfs[ci], px, yj, zUp);
            dArr[ci] = v;
            if (v < hung) hung = v;
          }
          for (let ci = 0; ci < nCovers; ci++) {
            const dd = dArr[ci] - hung;
            if (dd > BLEND_REACH) continue;
            const w = Math.exp(-dd * invBlend);
            if (w < 1e-3) continue;
            wsum += w;
            esum += w * partOff(plan.covers[ci], up);
          }
        } else {
          hung = dmin;
          wsum = w0;
          for (let ci = 0; ci < nCovers; ci++) {
            const w = weights[ci];
            if (w > 0) esum += w * partOff(plan.covers[ci], up);
          }
        }
        // Sculpted out, or in no closer than resting on what it covers.
        const off = esum / wsum, more = sculpt.at(p);
        field[idx] = bridged(dArr, hung, px, yj, zUp) - (more >= 0 ? off + more : Math.max(off + more, Math.min(off, rest)));
      }
    }
  }
  // Two legs are two tubes, seamed at the crotch: below the crotch each leg's
  // cloth keeps to its own side of the middle, its inner wall `rest` off it
  // (the two touching there, to drape apart). As one implicit surface the two
  // legs' stand-offs met wherever the thighs were under twice it apart, and
  // the shell spanned between them 14-16 cm below the body's crotch (a web, on
  // jeans), however wide they were cut. The crotch is where the cloth under
  // the body is (its stand-off below the crotch). The middle is a plane of the
  // grid's nodes, so each wall falls in a cell of its own, at any grid.
  if (legsApart) for (let k = 0, q = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++, q++) {
    const a = apart(grid.min[0] + i * H, grid.min[2] + k * H);
    if (a > field[q]) field[q] = a;
  }
  // Off the grid as fine as its thinnest part needs; then each part's
  // triangles as large as its own curvature allows.
  const net = surfaceNet(grid, field);
  // The same field at any point, from each part's distance read there: each
  // part's distance is smooth and reads true between the grid's nodes, but
  // where two parts meet (an armpit, a crotch, a neck) the field is the
  // nearer of the two, creased; read off the field's own grid the crease was
  // rounded a cell wide, and the armhole moved with the grid.
  const ws = new Float64Array(nCovers), ds = new Float64Array(nCovers);
  // `only`: that part's own surface (its distance less the stand-off), smooth
  // through a crease where the field takes the nearer part's.
  let lastNearest = 0, lastSink = 0;
  const coverNear = plan.covers.map((c) => nearTri.get(c.part)!), coverNbrs = plan.covers.map((c) => triNbrs.get(c.part)!), coverMesh = plan.covers.map((c) => meshes[c.part]), coverSpan = plan.covers.map((c) => closings.get(c.part));
  const coverPacked = plan.covers.map((c) => packTriangles(meshes[c.part].points, meshes[c.part].tris));
  const coverHint = plan.covers.map(() => ({ tri: -1, at: [0, 0, 0] }));
  const pdQ = [0, 0, 0];
  const footScratch = new Float64Array(3);
  const creaseAt = [0, 0, 0];
  const nearHit: NearestHit = { tri: -1, d: 0, x: 0, y: 0, z: 0 };
  // Each part's walks' starts (sheetSeeds), made when first asked for, on a
  // fixed 20 mm grid strictly symmetric around x = 0.
  const seedsOf = new Map<number, ReturnType<typeof sheetSeeds>>();
  const seedFor = (ci: number) => {
    let sd = seedsOf.get(ci);
    if (sd === undefined) {
      const b = boxes.get(plan.covers[ci].part)!;
      sd = sheetSeeds(coverMesh[ci].points, coverMesh[ci].tris, Math.min(EXACT_REACH, b.band) + bridge, b, coverPacked[ci]);
      seedsOf.set(ci, sd);
    }
    return sd;
  };
  /**
   * Cloth cannot follow a concave crease sharper than it bends. A part's
   * surface stood off by the cloth's stand-off folds into a crease wherever
   * it stands off further than the form under it curves in. There the cloth
   * runs round the ball it bridges with (`bridge`), resting where the cloth
   * is: the surface closed by it at the cloth's level, solved by two cutting
   * planes on packed triangles seeded from the fixed, X-symmetric 20 mm grid.
   */
  const creaseRounded = (ci: number, px: number, py: number, pz: number, de: number, read: number): number => {
    const footTri = coverHint[ci].tri;
    if (bridge <= 0 || footTri < 0 || de <= 1e-9) return read;
    creaseAt[0] = px; creaseAt[1] = py; creaseAt[2] = pz;
    const R = partOff(plan.covers[ci], creaseAt) + bridge;
    if (de >= R) return read;
    const sd = seedFor(ci);
    if (!sd) return read;
    const packed = coverPacked[ci], nb = coverNbrs[ci];
    const invDe = 1 / de;
    const nfx = (px - footScratch[0]) * invDe;
    const nfy = (py - footScratch[1]) * invDe;
    const nfz = (pz - footScratch[2]) * invDe;
    const reach = R - de;
    const c0x = px + reach * nfx;
    const c0y = py + reach * nfy;
    const c0z = pz + reach * nfz;
    if (isCreaseFree(sd, packed, c0x, c0y, c0z, nfx, nfy, nfz, R)) return read;
    nearestSeededPacked(sd.grid, sd.near, packed, nb, c0x, c0y, c0z, footTri, nearHit);
    if (nearHit.tri < 0 || nearHit.d < 1e-9) return read;
    const firstGap = R - nearHit.d;
    // Straight out a bridge from the cloth there, nothing nearer it: the cloth follows its surface.
    if (firstGap <= 1e-9) return read;

    let tri = nearHit.tri;
    const invD0 = 1 / nearHit.d;
    let p0gx = (c0x - nearHit.x) * invD0, p0gy = (c0y - nearHit.y) * invD0, p0gz = (c0z - nearHit.z) * invD0;
    let p0cx = c0x + firstGap * p0gx, p0cy = c0y + firstGap * p0gy, p0cz = c0z + firstGap * p0gz;
    let p1gx = 0, p1gy = 0, p1gz = 0, p1cx = 0, p1cy = 0, p1cz = 0;
    let nPlanes = 1;

    // Initial q: projection of p onto plane 0.
    const v0Init = (p0cx - px) * p0gx + (p0cy - py) * p0gy + (p0cz - pz) * p0gz;
    let qx = px + v0Init * p0gx, qy = py + v0Init * p0gy, qz = pz + v0Init * p0gz;
    let best = Infinity, lastGap = firstGap;

    for (let it = 0; it < 32; it++) {
      nearestSeededPacked(sd.grid, sd.near, packed, nb, qx, qy, qz, tri, nearHit);
      if (nearHit.tri < 0 || nearHit.d < 1e-9) break;
      tri = nearHit.tri;
      const gap = R - nearHit.d;
      lastGap = gap;
      if (Math.abs(gap) < 1e-8) { best = Math.hypot(qx - px, qy - py, qz - pz); break; }
      const invD = 1 / nearHit.d;
      const gx = (qx - nearHit.x) * invD, gy = (qy - nearHit.y) * invD, gz = (qz - nearHit.z) * invD;
      const cx = qx + gap * gx, cy = qy + gap * gy, cz = qz + gap * gz;
      if (nPlanes < 2) {
        p1gx = gx; p1gy = gy; p1gz = gz; p1cx = cx; p1cy = cy; p1cz = cz;
        nPlanes = 2;
      } else {
        const like0 = p0gx * gx + p0gy * gy + p0gz * gz;
        const like1 = p1gx * gx + p1gy * gy + p1gz * gz;
        if (like0 >= like1) {
          p0gx = gx; p0gy = gy; p0gz = gz; p0cx = cx; p0cy = cy; p0cz = cz;
        } else {
          p1gx = gx; p1gy = gy; p1gz = gz; p1cx = cx; p1cy = cy; p1cz = cz;
        }
      }
      // Nearest point to p inside the active half-spaces.
      const v0 = (p0cx - px) * p0gx + (p0cy - py) * p0gy + (p0cz - pz) * p0gz;
      let nx0: number, ny0: number, nz0: number;
      if (nPlanes === 1) {
        nx0 = px + v0 * p0gx; ny0 = py + v0 * p0gy; nz0 = pz + v0 * p0gz;
      } else {
        const v1 = (p1cx - px) * p1gx + (p1cy - py) * p1gy + (p1cz - pz) * p1gz;
        const cc = p0gx * p1gx + p0gy * p1gy + p0gz * p1gz;
        const ok0 = -v1 + v0 * cc >= -1e-12;
        const ok1 = -v0 + v1 * cc >= -1e-12;
        if (ok0 && (!ok1 || Math.abs(v0) <= Math.abs(v1))) {
          nx0 = px + v0 * p0gx; ny0 = py + v0 * p0gy; nz0 = pz + v0 * p0gz;
        } else if (ok1) {
          nx0 = px + v1 * p1gx; ny0 = py + v1 * p1gy; nz0 = pz + v1 * p1gz;
        } else {
          const det = 1 - cc * cc;
          if (det > 1e-12) {
            const al = (v0 - cc * v1) / det, be = (v1 - cc * v0) / det;
            nx0 = px + al * p0gx + be * p1gx;
            ny0 = py + al * p0gy + be * p1gy;
            nz0 = pz + al * p0gz + be * p1gz;
          } else {
            nx0 = p0cx; ny0 = p0cy; nz0 = p0cz;
          }
        }
      }
      const moved = Math.hypot(nx0 - qx, ny0 - qy, nz0 - qz);
      qx = nx0; qy = ny0; qz = nz0;
      if (moved < 1e-8) { best = Math.hypot(qx - px, qy - py, qz - pz); break; }
    }
    if (!Number.isFinite(best) && Math.abs(lastGap) < 1e-4) best = Math.hypot(qx - px, qy - py, qz - pz);
    if (!Number.isFinite(best)) return read;
    return Math.min(read, R - best + (read - de));
  };
  /**
   * A part's distance at a point, from the grid's reading `dg` there: the
   * exact distance to its mesh, where the grid knows which triangles are
   * near, less what the closing took off there where it spanned a hollow
   * (past SPAN_NOISE: under it, the closing's own sweep only); the grid's
   * where no triangle is known (far off).
   */
  const partDist = (ci: number, px: number, py: number, pz: number, dg: number): number => {
    if (dg <= -H) return dg;
    const m = coverMesh[ci];
    // Within one grid cell of the surface, trilinear grid interpolation can flip
    // the sign of dg across concave/convex curvature; query exact signed distance
    // so partDist is continuous across dg = 0 on both sides of x = 0.
    let de = exactMeshDistance(grid, coverNear[ci], m.points, m.tris, coverNbrs[ci], px, py, pz, coverHint[ci], coverPacked[ci], bridge > 0 ? footScratch : undefined, dg < H);
    if (de === null) return dg;
    if (de <= 0) return de;
    // A flared leg's distance as its grid's is: at least its tube's.
    const onMesh = de;
    if (limbCapS.has(plan.covers[ci].part)) { pdQ[0] = px; pdQ[1] = py; pdQ[2] = pz; de = Math.max(de, flareTube(plan.covers[ci], pdQ)); }
    const sp = coverSpan[ci];
    const read = sp ? de - spanned(spanAt(sp, px, py, pz)) : de;
    // Only the body skin has intra-part concave creases (clefts, spine, cleavage);
    // limb tubes are convex lofts refilleted at their joints (rounding a bent
    // elbow or knee webs across the crook), and flared tubes are already round.
    return de > onMesh || plan.covers[ci].part !== 'skin' ? read : creaseRounded(ci, px, py, pz, de, read);
  };
  const fpQ = [0, 0, 0];
  const fieldPoint = (px: number, py: number, pz: number, only = -1, sinkOnly = false): number => {
    let dmin = Infinity;
    for (let ci = 0; ci < nCovers; ci++) { const v = sampleGridXYZ(grid, partSdfs[ci], px, py, pz); ds[ci] = v; if (v < dmin) dmin = v; }
    // Read exactly, every part near enough to weigh in: the blend of their stand-offs moved with the grid too.
    if (dmin <= EXACT_REACH) {
      const g0 = dmin;
      dmin = Infinity;
      for (let ci = 0; ci < nCovers; ci++) { if (ds[ci] < g0 + EXACT_WEIGH) ds[ci] = partDist(ci, px, py, pz, ds[ci]); if (ds[ci] < dmin) dmin = ds[ci]; }
    }
    const kk = Math.min(nz - 1, Math.max(0, Math.round((pz - grid.min[2]) / H)));
    lastSink = 0;
    if (dmin > reachByK[kk]) return legsApart ? Math.max(dmin, apart(px, pz)) : dmin;
    let w0 = 0, anyZDep = 0, constSinkSum = 0;
    for (let ci = 0; ci < nCovers; ci++) {
      const dd = ds[ci] - dmin;
      if (dd > BLEND_REACH) { ws[ci] = 0; continue; }
      const w = Math.exp(-dd * invBlend);
      if (w < 1e-3) { ws[ci] = 0; continue; }
      ws[ci] = w; w0 += w;
      if (coverZDep[ci]) anyZDep = 1; else constSinkSum += w * coverConstSink[ci];
    }
    let sink = 0;
    if (!anyZDep) sink = constSinkSum / w0;
    else {
      fpQ[0] = px; fpQ[1] = py;
      for (let it = 0; it < 3; it++) {
        fpQ[2] = pz + sink;
        let next = constSinkSum;
        for (let ci = 0; ci < nCovers; ci++) if (ws[ci] && coverZDep[ci]) next += ws[ci] * Math.max(0, partOff(plan.covers[ci], fpQ, false) - rest);
        sink = next / w0;
      }
    }
    lastSink = sink;
    // Asked only how far it is lifted (sinkAt): the rest of the reading is not needed.
    if (sinkOnly) return NaN;
    const zUp = pz + sink;
    fpQ[0] = px; fpQ[1] = py; fpQ[2] = zUp;
    let hung = Infinity, wsum = 0, esum = 0;
    if (sink > 0) {
      let gmin = Infinity;
      for (let ci = 0; ci < nCovers; ci++) { const v = sampleGridXYZ(grid, partSdfs[ci], px, py, zUp); ds[ci] = v; if (v < gmin) gmin = v; }
      for (let ci = 0; ci < nCovers; ci++) if (ci === only || ds[ci] < gmin + EXACT_WEIGH) ds[ci] = partDist(ci, px, py, zUp, ds[ci]);
      for (let ci = 0; ci < nCovers; ci++) if (ds[ci] < hung) { hung = ds[ci]; lastNearest = ci; }
      for (let ci = 0; ci < nCovers; ci++) {
        const dd = ds[ci] - hung;
        if (dd > BLEND_REACH) continue;
        const w = Math.exp(-dd * invBlend);
        if (w < 1e-3) continue;
        wsum += w; esum += w * partOff(plan.covers[ci], fpQ);
      }
    } else {
      for (let ci = 0; ci < nCovers; ci++) if (ds[ci] < hung) { hung = ds[ci]; lastNearest = ci; }
      wsum = w0;
      for (let ci = 0; ci < nCovers; ci++) {
        const w = ws[ci];
        if (w > 0) esum += w * partOff(plan.covers[ci], fpQ);
      }
    }
    const off = esum / wsum;
    fpQ[2] = pz;
    const more = sculpt.at(fpQ);
    const v = bridged(ds, hung, px, py, sink > 0 ? zUp : pz, only) - (more >= 0 ? off + more : Math.max(off + more, Math.min(off, rest)));
    return legsApart ? Math.max(v, apart(px, pz)) : v;
  };
  /** The field off its grid: enough to size triangles by and to tell the two sides alike. */
  const fieldGrid = (p: number[]) => sampleGrid(grid, field, p);
  // Along the grid's gradient (near enough in direction; the value read exactly is what it converges to).
  const SURFACE_FINE_TOL = 1e-6;
  const SURFACE_TOL = 1e-5;
  const inv2eGrid = 1 / (2 * gradH);
  const ontoExact = (p: number[]) => {
    for (let it = 0; it < 4; it++) {
      const px = p[0], py = p[1], pz = p[2];
      const v = fieldPoint(px, py, pz);
      if (Math.abs(v) < SURFACE_FINE_TOL) return;
      const gx = (sampleGridXYZ(grid, field, px + gradH, py, pz) - sampleGridXYZ(grid, field, px - gradH, py, pz)) * inv2eGrid;
      const gy = (sampleGridXYZ(grid, field, px, py + gradH, pz) - sampleGridXYZ(grid, field, px, py - gradH, pz)) * inv2eGrid;
      const gz = (sampleGridXYZ(grid, field, px, py, pz + gradH) - sampleGridXYZ(grid, field, px, py, pz - gradH)) * inv2eGrid;
      const l2 = gx * gx + gy * gy + gz * gz;
      if (l2 < 1e-12) break;
      const step = v / l2;
      p[0] = px - step * gx; p[1] = py - step * gy; p[2] = pz - step * gz;
    }
    // Where the grid's gradient is not the surface's (the gap between two
    // legs, narrower than a cell, its middle a crease the grid reads flat), a
    // point left millimetres off it: there by the field's own gradient.
    // Read a tenth of a millimetre either way, so the crease is never read
    // across; never onto the other side of the middle (the other leg's wall).
    const e = 1e-4, inv2e = 1 / (2 * e);
    for (let it = 0; it < 16; it++) {
      const px = p[0], py = p[1], pz = p[2];
      const v = fieldPoint(px, py, pz);
      if (Math.abs(v) < SURFACE_TOL) return;
      const gx = (fieldPoint(px + e, py, pz) - fieldPoint(px - e, py, pz)) * inv2e;
      const gy = (fieldPoint(px, py + e, pz) - fieldPoint(px, py - e, pz)) * inv2e;
      const gz = (fieldPoint(px, py, pz + e) - fieldPoint(px, py, pz - e)) * inv2e;
      const l2 = gx * gx + gy * gy + gz * gz;
      if (l2 < 1e-12) return;
      let s = 1, moved = false;
      const av = Math.abs(v), vOverL2 = v / l2;
      for (let half = 0; half < 6 && !moved; half++, s *= 0.5) {
        const dx = s * vOverL2 * gx, dy = s * vOverL2 * gy, dz = s * vOverL2 * gz;
        const qx = px - dx, qy = py - dy, qz = pz - dz;
        if (Math.hypot(dx, dy, dz) > H || (legsApart && qx * px < 0)) continue;
        if (Math.abs(fieldPoint(qx, qy, qz)) < av) { p[0] = qx; p[1] = qy; p[2] = qz; moved = true; }
      }
      if (!moved) return;
    }
  };

  const stages: StageInvariantSnapshot[] | null = options.checkInvariants ? [] : null;

  const fine = { points: net.points, tris: largestPieces(net.points.length, net.tris) };
  // On sweeping flared/trained garments (kept surface area past COARSEN_FROM_M2), let
  // low-curvature regions far from the body coarsen smoothly toward cloth spacing (~36 mm)
  // while keeping body-adjacent regions capped at `hMax` with no step discontinuity.
  const limbEndMax = new Map<LimbName, number>();
  let roughZMin = -Infinity, roughZMax = Infinity;
  for (const ct of plan.cuts) {
    if (ct.kind === 'limbEnd') {
      const lim = ct.s + profileMax(ct.profile) + 0.03;
      limbEndMax.set(ct.limb, Math.max(limbEndMax.get(ct.limb) ?? -Infinity, lim));
    } else if (ct.kind === 'hem' && !ct.on) {
      roughZMin = Math.max(roughZMin, ct.z - ct.train - profileMax(ct.profile) - 0.03);
    } else if (ct.kind === 'waist') {
      roughZMax = Math.min(roughZMax, ct.z + profileMax(ct.profile) + 0.03);
    }
  }
  const roughlyKept = (p: number[]) => {
    if (p[2] < roughZMin || p[2] > roughZMax) return false;
    if (limbEndMax.size) {
      const part = nearest(p);
      if (part !== 'skin' && part !== 'webL' && part !== 'webR') {
        const sMax = limbEndMax.get(part);
        if (sMax !== undefined && alongLimb(part, p) > sMax) return false;
      }
    }
    return true;
  };
  let keptArea = 0;
  for (let t = 0; t < fine.tris.length; t += 3) {
    const a = fine.points[fine.tris[t]], b = fine.points[fine.tris[t + 1]], c = fine.points[fine.tris[t + 2]];
    const mc = [(a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3, (a[2] + b[2] + c[2]) / 3];
    if (!roughlyKept(mc)) continue;
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
    const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
    keptArea += Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) * 0.5;
  }
  const maxEdge = keptArea > COARSEN_FROM_M2
    ? Math.min(0.036, hMax * Math.pow(keptArea / COARSEN_FROM_M2, 0.75))
    : hMax;
  const bentCrooks: { cx: number; cy: number; cz: number; bx: number; by: number; bz: number; r: number; minCap: number }[] = [];
  for (const c of plan.covers) {
    const limb = limbOf(c.part);
    if (!limb) continue;
    for (const jt of limb.path.joints) {
      if (jt.bend <= 25) continue;
      const cc = limb.path.at(jt.at);
      const tIn = limb.path.tangent(Math.max(0, jt.at - 0.08)), tOut = limb.path.tangent(Math.min(limb.length, jt.at + 0.08));
      const dx = tOut[0] - tIn[0], dy = tOut[1] - tIn[1], dz = tOut[2] - tIn[2];
      const dl = Math.hypot(dx, dy, dz);
      if (dl < 1e-6) continue;
      const sec = limb.section(jt.at), rad = Math.max(sec.w, sec.h) + c.off + 0.04;
      const strength = Math.min(1, (jt.bend - 25) / 55);
      bentCrooks.push({ cx: cc[0], cy: cc[1], cz: cc[2], bx: dx / dl, by: dy / dl, bz: dz / dl, r: Math.max(0.11, 1.5 * rad), minCap: hMax - (hMax - H) * 0.85 * strength });
    }
  }
  const edgeCapAt = (p: number[]) => {
    let cap = hMax;
    if (maxEdge > hMax) {
      let dMin = Infinity;
      for (let ci = 0; ci < nCovers; ci++) {
        const d = sampleGridXYZ(grid, partSdfs[ci], p[0], p[1], p[2]);
        if (d < dMin) dMin = d;
      }
      const u = Math.min(1, Math.max(0, (dMin - COARSEN_BODY_CLEAR) / COARSEN_BODY_CLEAR));
      const s = u * u * (3 - 2 * u);
      cap = hMax + (maxEdge - hMax) * s;
    }
    for (let bi = 0; bi < bentCrooks.length; bi++) {
      const bc = bentCrooks[bi];
      const vx = p[0] - bc.cx, vy = p[1] - bc.cy, vz = p[2] - bc.cz;
      const dist = Math.hypot(vx, vy, vz);
      if (dist >= bc.r) continue;
      const into = (vx * bc.bx + vy * bc.by + vz * bc.bz) / Math.max(1e-6, dist);
      if (into <= -0.15) continue;
      const wDist = 1 - dist / bc.r;
      const wDir = Math.min(1, (into + 0.15) / 0.65);
      const w = wDist * wDir;
      cap = Math.min(cap, cap - (cap - bc.minCap) * w);
    }
    return cap;
  };
  const want = fine.points.map((p) => curvatureSize(fieldGrid, p, H, H, edgeCapAt(p)));
  {
    const nbr: number[][] = fine.points.map(() => []);
    for (let t = 0; t < fine.tris.length; t += 3) for (let e = 0; e < 3; e++) nbr[fine.tris[t + e]].push(fine.tris[t + ((e + 1) % 3)]);
    for (let it = 0; it < 3; it++) {
      const next = want.map((w, i) => nbr[i].reduce((m, j) => Math.min(m, want[j] * 1.25), w));
      for (let i = 0; i < want.length; i++) want[i] = next[i];
    }
  }
  const coarse = coarsenSurface(fine.points, fine.tris, want, ontoField(grid, field));
  // Then onto the surface as it is between the grid's nodes; not through itself where it lies folded close (a crotch between two legs).
  {
    const onGrid = coarse.points.map((p) => p.slice());
    for (const p of coarse.points) ontoExact(p);
    uncrossTo(coarse.points, coarse.tris, onGrid);
    if (stages) stages.push(assertShellStage('ontoSurface', coarse.points, coarse.tris, { surfaceResidual: (p) => fieldPoint(p[0], p[1], p[2]) }));
  }
  const points = coarse.points;
  let tris = coarse.tris;

  // Cut and seamed where the form says (a waist at the waist), so a girth
  // cut is the form's there with its ease: on the surface lifted back up by
  // what it hangs, and let down again once cut (below). Cut where it hangs,
  // the waist seam was the form's girth from higher up, loose, and slid down
  // the hips (7 cm under a gathered skirt). Lifting only by how far a point
  // stands off past resting (so a shoulder is cut where it lies) put the
  // back of a waist at another height from its front: measured worse.
  // What a point is lifted by, worked at the point as the surface is (fieldPoint): off the grid, it moved the seams cut on the lifted surface with it.
  const sinkAt = (p: number[]) => { fieldPoint(p[0], p[1], p[2], -1, true); return Math.max(0, lastSink); };
  for (const p of points) p[2] += sinkAt(p);

  // ---- Openings.
  // A draft's plane, and where on the garment it applies.
  const planeDist = (pl: GarmentPlane, p: number[]) => {
    const pt = resolveGarmentPoint(pl.point, form);
    return ((p[0] - pt[0]) * pl.normal[0] + (p[1] - pt[1]) * pl.normal[1] + (p[2] - pt[2]) * pl.normal[2]) / (Math.hypot(pl.normal[0], pl.normal[1], pl.normal[2]) || 1);
  };
  // `p` as the plan draws it (straightened), `at` where it is (whose part it is on).
  const inPlaneMask = (pl: GarmentPlane, p: number[], isFront: boolean, at = p, part?: Part) => {
    let zOk = true;
    if (pl.z) {
      const [z0, z1] = resolveGarmentHeightRange(pl.z, form);
      zOk = p[2] >= Math.min(z0, z1) && p[2] <= Math.max(z0, z1);
    }
    return matchesOnMask(pl.on, part ?? nearest(at), isFront, p[0])
      && (pl.front === undefined || isFront === pl.front)
      && zOk
      && (!pl.x || (p[0] >= pl.x[0] && p[0] <= pl.x[1]));
  };
  // Where round a part a point is, for an edge profile (GarmentEdge): round
  // the body from the centre front toward the wearer's left (+x); round a
  // limb from its underside toward the front.
  const bodyTurn = (dx: number, dy: number) => turnRound(dx, dy, 0, [0, -1, 0], [1, 0, 0]);
  const limbTurn = (limb: LimbName, p: number[]) => {
    const path = limbs[limb].path, cl = path.closest(p, limbs[limb].length + 0.2), T = path.tangent(cl.s);
    const flat = (v: number[]) => { const k = v[0] * T[0] + v[1] * T[1] + v[2] * T[2]; return [v[0] - k * T[0], v[1] - k * T[1], v[2] - k * T[2]]; };
    const unitV = (v: number[]) => { const l = Math.hypot(v[0], v[1], v[2]) || 1; return [v[0] / l, v[1] / l, v[2] / l]; };
    // A limb near upright (the head) has no underside to start from: round
    // it from the front toward the wearer's left, as round the body.
    const fd = flat([0, 0, -1]);
    if (Math.hypot(fd[0], fd[1], fd[2]) < 0.5) return turnRound(p[0] - cl.p[0], p[1] - cl.p[1], p[2] - cl.p[2], unitV(flat([0, -1, 0])), unitV(flat([1, 0, 0])));
    const down = unitV(fd);
    const fwd = unitV([T[1] * down[2] - T[2] * down[1], T[2] * down[0] - T[0] * down[2], T[0] * down[1] - T[1] * down[0]]);
    // Toward the front (-y) whichever way the limb runs.
    const f = fwd[1] > 0 ? fwd.map((v) => -v) : fwd;
    return turnRound(p[0] - cl.p[0], p[1] - cl.p[1], p[2] - cl.p[2], down, f);
  };
  const cutValue = (c: GarmentCut, p: number[]): number => {
    const [x, y, z] = p;
    switch (c.kind) {
      case 'neckline': if (c.shapeFront || c.shapeBack) {
        // Shaped: the edge drops depth x profile(t) at t = |x| / half across,
        // front and back blended round the neck as the depths are.
        const cy = centreY(z), s = form.height / 1.75;
        const r = Math.hypot(x, y - cy), u = r > 1e-6 ? 0.5 * (1 + (y - cy) / r) : 0.5;
        const sm = u * u * (3 - 2 * u), t = Math.min(1, Math.abs(x) / c.half);
        const round = Math.sqrt(Math.max(0, 1 - t * t));
        const dropF = c.front * (c.shapeFront ? profileAt(c.shapeFront, t) : round), dropB = c.back * (c.shapeBack ? profileAt(c.shapeBack, t) : round);
        const zTop = L.hpsZ - 0.015 * s * Math.min(1, Math.abs(x) / c.half) * (1 - Math.abs(2 * u - 1));
        let v = Math.max(zTop - z - (dropF + (dropB - dropF) * sm), Math.abs(x) - c.half);
        if (z > L.hpsZ - 0.01 * s) v = Math.min(v, r - c.half);
        return v;
      } else {
        // An ellipse down from the shoulder line round the neck, blending
        // smoothly between front and back depths so the shoulder seam has no step.
        const cy = centreY(z), s = form.height / 1.75;
        const r = Math.hypot(x, y - cy), u = r > 1e-6 ? 0.5 * (1 + (y - cy) / r) : 0.5;
        const sm = u * u * (3 - 2 * u);
        const depth = c.front + (c.back - c.front) * sm;
        const zTop = L.hpsZ - 0.015 * s * Math.min(1, Math.abs(x) / c.half) * (1 - Math.abs(2 * u - 1));
        let v = (Math.hypot(x / c.half, Math.max(0, zTop - z) / depth) - 1) * c.half;
        if (z > L.hpsZ - 0.01 * s) v = Math.min(v, r - c.half);
        return v;
      }
      case 'armhole': {
        const arm = limbs[c.limb], cl = arm.path.closest(p, arm.path.jointAt), R = arm.section(Math.max(0, cl.s)).w + c.extra;
        // Round the arm from its root on, not round its root on every side:
        // a ball there reached over the shoulder to the neck and cut the
        // shoulder away (a sleeveless top's front and back met nowhere).
        if (cl.s <= 1e-9) {
          const o = arm.path.at(0), t = arm.path.tangent(0), sr = (x - o[0]) * t[0] + (y - o[1]) * t[1] + (z - o[2]) * t[2];
          if (sr < 0) return Math.max(Math.hypot(x - o[0] - t[0] * sr, y - o[1] - t[1] * sr, z - o[2] - t[2] * sr) - R, -sr);
        }
        return Math.hypot(x - cl.p[0], y - cl.p[1], z - cl.p[2]) - R;
      }
      case 'hem': {
        if (!on(c.on, p)) return 1;
        const [hx, hy, hz] = straightened(p);
        const cy = centreY(hz), back = Math.max(0, (hy - cy) / Math.max(1e-6, Math.hypot(hx, hy - cy)));
        return hz - (c.z - c.train * back * back - (c.profile ? profileAt(c.profile, bodyTurn(hx, hy - cy)) : 0));
      }
      case 'waist': return on(c.on, p) ? c.z + (c.profile ? profileAt(c.profile, bodyTurn(x, y - centreY(z))) : 0) - z : 1;
      case 'limbEnd': return on(c.on, p) ? c.s + (c.profile ? profileAt(c.profile, limbTurn(c.limb, p)) : 0) - alongLimb(c.limb, p) : 1;
      case 'limbStart': return on(c.on, p) ? alongLimb(c.limb, p) - c.s + (c.profile ? profileAt(c.profile, limbTurn(c.limb, p)) : 0) : 1;
      case 'plane': { const q = straightened(p); return inPlaneMask(c, q, q[1] < centreY(q[2]), p) ? -planeDist(c, q) : 1; }
    }
  };
  // A shaped edge (GarmentEdge) cut across triangles a quarter the size, so
  // its corners keep their points (a V's tip came out 2 cm short).
  const shaped = plan.cuts.filter((c) => ('profile' in c && c.profile) || (c.kind === 'neckline' && (c.shapeFront || c.shapeBack)));
  if (shaped.length) {
    // Midpoints stay on the chords: the points are lifted by their sink here,
    // off the field, and a chord of a 2 cm edge strays well under a millimetre.
    tris = refineNear(points, tris, (p) => shaped.reduce((v, c) => Math.min(v, cutValue(c, p)), 1));
  }
  // Where two cuts come within a triangle of each other (a strap between a
  // neckline and an armhole), triangles a quarter the size, each new point on
  // the surface: a strip one triangle wide was cut through, and the garment
  // came apart there on one side and not the other.
  if (plan.cuts.length > 1) {
    const nextNearest = (p: number[]) => {
      let a = Infinity, b = Infinity;
      for (const c of plan.cuts) { const v = Math.abs(cutValue(c, p)); if (v < a) { b = a; a = v; } else if (v < b) b = v; }
      return Math.max(b, 1e-6) / STRIP_REACH;
    };
    const before = points.length;
    tris = refineNear(points, tris, nextNearest);
    for (let i = before; i < points.length; i++) {
      const p = points[i];
      let z = p[2] - sinkAt(p);
      z = p[2] - sinkAt([p[0], p[1], z]);
      const u = [p[0], p[1], z];
      ontoExact(u);
      p[0] = u[0]; p[1] = u[1]; p[2] = u[2] + sinkAt(u);
    }
  }
  // The size of the triangles round each point (a cut point, the edge it cut):
  // a short edge where a cut crossed is short for the triangles there.
  const size = new Float64Array(points.length);
  {
    const count = new Uint16Array(points.length);
    for (let t = 0; t < tris.length; t += 3) for (let e = 0; e < 3; e++) {
      const a = tris[t + e], b = tris[t + ((e + 1) % 3)], l = Math.hypot(points[a][0] - points[b][0], points[a][1] - points[b][1], points[a][2] - points[b][2]);
      size[a] += l; size[b] += l; count[a] += 2; count[b] += 2;
    }
    for (let i = 0; i < points.length; i++) size[i] = count[i] ? size[i] / count[i] : H;
  }
  const cutsAt = (p: number[]) => plan.cuts.reduce((v, c) => Math.min(v, cutValue(c, p)), 1);
  // Drafted the same either side, or not (shellMirror): where it is cut, how
  // far it hangs, how it is sculpted and where it stands off the form, each
  // the same at a point's mirror image.
  let sameSides: boolean;
  let mirrorSkipReason: string | undefined;
  {
    const d = garmentSettings(draft);
    const explicitAsym =
      !!(d.over && d.over !== 'head') ||
      Math.abs((d.sleeveL ?? d.sleeve ?? 0) - (d.sleeveR ?? d.sleeve ?? 0)) > 1e-6 ||
      sleeveCut(draft, 'armL') !== sleeveCut(draft, 'armR');
    if (explicitAsym) {
      sameSides = false;
      mirrorSkipReason = 'explicitAsym';
    } else {
      const m = (p: number[]) => [-p[0], p[1], p[2]];
      let field = 0, drafted = 0;
      let badP: number[] | undefined;
      for (const p of points) {
        const a = cutsAt(p), b = cutsAt(m(p));
        if (Math.min(Math.abs(a), Math.abs(b)) < 2 * H) drafted = Math.max(drafted, Math.abs(a - b));
        // What the cuts take away need not be the same either side (a hand past a cuff).
        if (Math.max(a, b) < -2 * H) continue;
        const sp = sinkAt(p), smp = sinkAt(m(p));
        const u = [p[0], p[1], p[2] - sp];
        drafted = Math.max(drafted, Math.abs(sculpt.at(m(u)) - sculpt.at(u)));
        // As the surface is read (fieldPoint): off the grid, whose nodes need not lie the same either side, a shell the same both sides read up to a couple of millimetres apart.
        const mu = m(u);
        const fDiff = Math.abs(fieldPoint(mu[0], mu[1], mu[2]) - fieldPoint(u[0], u[1], u[2]));
        field = Math.max(field, Math.abs(smp - sp), fDiff);
        // Once either side differs past what is the same, it is not: the rest need not be read.
        if (field > SAME_SURFACE || drafted > SAME_SIDES) { badP = p; break; }
      }
      sameSides = field <= SAME_SURFACE && drafted <= SAME_SIDES;
      if (!sameSides) mirrorSkipReason = `preClip field=${(field * 1000).toFixed(3)}mm drafted=${(drafted * 1000).toFixed(3)}mm at ${badP?.map((v) => v.toFixed(4)).join(',')}`;
    }
  }
  const clipped = clipSurface(points, tris, cutsAt);
  tris = clipped.tris;
  const sizeAt = Array.from(size);
  for (const [k, id] of clipped.crossing) { const [a, b] = k.split(',').map(Number); sizeAt[id] = (size[a] + size[b]) / 2; }
  {
    const remap = collapseShortBoundaryEdges(points, tris, (a, b) => 0.35 * Math.min(sizeAt[a] ?? H, sizeAt[b] ?? H));
    const kept: number[] = [];
    for (let t = 0; t < tris.length; t += 3) {
      const a = remap[tris[t]], b = remap[tris[t + 1]], c = remap[tris[t + 2]];
      if (a !== b && b !== c && a !== c) kept.push(a, b, c);
    }
    tris = largestPieces(points.length, kept);
  }

  // ---- The open edges, named for the cut each lies on (before anything moves).
  const cutName = (c: GarmentCut): string => {
    switch (c.kind) {
      case 'neckline': return 'neckline';
      case 'hem': return 'hem';
      case 'waist': return 'waist';
      case 'armhole': return `armhole${c.limb.slice(3)}`;
      case 'limbEnd': return c.limb.startsWith('arm') ? `cuff${c.limb.slice(3)}` : 'end';
      case 'limbStart': return 'top';
      case 'plane': return c.name ?? 'cut';
    }
  };
  let edges: GarmentShell['edges'] = [];
  {
    const n = points.length, seen = new Set<number>();
    const once = new Map<number, [number, number]>();
    for (let t = 0; t < tris.length; t += 3) for (let e = 0; e < 3; e++) {
      const a = tris[t + e], b = tris[t + ((e + 1) % 3)], k = a < b ? a * n + b : b * n + a;
      if (seen.has(k)) once.delete(k); else { seen.add(k); once.set(k, [a, b]); }
    }
    for (const [a, b] of once.values()) {
      let best = 'edge', bd = 0.5 * Math.max(sizeAt[a] ?? H, sizeAt[b] ?? H);
      for (const c of plan.cuts) { const d = Math.max(Math.abs(cutValue(c, points[a])), Math.abs(cutValue(c, points[b]))); if (d < bd) { bd = d; best = cutName(c); } }
      edges.push({ name: best, path: [a, b] });
    }
  }

  const shellWarnings: string[] = [];
  for (const rawCurve of draft.curves ?? []) {
    if ((rawCurve.points?.length ?? 0) < 2) {
      shellWarnings.push(`curves '${rawCurve.name}': requires at least 2 control points; skipped.`);
    }
  }
  const CURVE_MISS_M = 0.12;
  // ---- Lines drawn on it (GarmentCurve), laid where it is cut: on the surface lifted as it is here.
  const liftCurve = (line: ResolvedGarmentCurve): ResolvedGarmentCurve => ({ ...line, points: line.points.map((p) => [p[0], p[1], p[2] + sinkAt(p)] as [number, number, number]) });
  // Drawn cuts, with the openings: the smaller part each cuts off taken away,
  // its edge named for it. One that cuts nothing off is left as a slit.
  const slits: { name: string; path: [number, number] }[] = [];
  // Lines drafted on the middle (x = 0): a centre seam, a body's front
  // opening, a plane through it square to it, a curve whose every drafted
  // point is on it. Each is cut along x itself, and kept whole through the
  // halving and mirroring below, by its name: a curve cut along its
  // projected path wandered 1.7 mm either side of the middle, and the
  // halving broke it in three. A name also cut off the middle (two lines
  // drawn under one name) is not.
  const middleNames = new Set<string>(), offMiddle = new Set<string>();
  const onMiddle = (name: string) => middleNames.has(name) && !offMiddle.has(name);
  const drawnOnMiddle = (line: { points: number[][] }) => line.points.every((p) => p[0] === 0);
  // x, signed as the curve's own cut is (its lips' sides as it names them).
  const middleCut = (f: (p: number[]) => number, path: number[][]) => { const q = path[Math.floor(path.length / 2)], s = f([q[0] + 0.01, q[1], q[2]]) > 0 ? 1 : -1; return (p: number[]) => s * p[0]; };
  // The function each named line was cut along (zero on it), to put its points back on it once all are cut.
  const lineFns = new Map<string, ((p: number[]) => number)[]>();
  const lineFn = (name: string, f: (p: number[]) => number) => { const l = lineFns.get(name); if (l) l.push(f); else lineFns.set(name, [f]); };
  // Where a line ends short of any other (a dart's point): zero there.
  const lineEnds = new Map<string, ((p: number[]) => number)[]>();
  const lineEnd = (name: string, f: (p: number[]) => number) => { const l = lineEnds.get(name); if (l) l.push(f); else lineEnds.set(name, [f]); };
  // A plane's line lies on the plane: its window (z, x, front, on) says where
  // it cuts, not where the line is. Read through the window, a point at the
  // window's edge (a roll line's top, where it meets the neckline at zr) was
  // settled by differences across it, and each pass moved it off the line.
  const lineExact = new Map<(p: number[]) => number, (p: number[]) => number>();
  for (const c of plan.cuts) {
    const f = (p: number[]) => cutValue(c, p);
    lineFn(cutName(c), f);
    if (c.kind === 'plane') lineExact.set(f, (p) => -planeDist(c, straightened(p)));
  }
  for (const line of shellLines(draft.curves, form)) {
    if (line.kind !== 'cut') continue;
    const curve = surfaceCurve(liftCurve(line), points, tris);
    if (!curve) {
      shellWarnings.push(`curves '${line.name}' (cut): could not be projected onto the garment surface.`);
      continue;
    }
    if ((curve.minControlDist ?? 0) > CURVE_MISS_M) {
      shellWarnings.push(`curves '${line.name}' (cut): control points missed all garment panels (nearest surface ${Math.round((curve.minControlDist ?? 0) * 1000)} mm away).`);
    }
    const slit = curveSlit(curve), middle = drawnOnMiddle(line), sf = middle ? middleCut(slit.f, curve.path) : slit.f;
    lineFn(line.name, sf);
    const locked = new Set<number>(edges.flatMap((e) => e.path));
    const r = splitAlong(points, tris, sf, (c, corners) => slit.where(c, corners), locked);
    if (r.edges.length === 0) {
      shellWarnings.push(`curves '${line.name}' (cut): produced zero split edges on the garment.`);
      continue;
    }
    (middle ? middleNames : offMiddle).add(line.name);
    tris = r.tris;
    edges = carryThrough(edges, r.split);
    const parts = splitPanels(points.length, tris, r.edges);
    const n = points.length, key = (a: number, b: number) => (a < b ? a * n + b : b * n + a);
    const onLine = new Set(r.edges.map(([a, b]) => key(a, b)));
    const area = (t: number) => { const [a, b, c] = [0, 1, 2].map((k) => points[tris[3 * t + k]]); const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]]; return Math.hypot(u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]) / 2; };
    const touching = parts.filter((p) => p.some((t) => [0, 1, 2].some((e) => onLine.has(key(tris[3 * t + e], tris[3 * t + ((e + 1) % 3)])))));
    if (touching.length < 2) { for (const e of r.edges) slits.push({ name: line.name, path: e }); continue; }
    const sized = touching.map((p) => ({ p, a: p.reduce((acc, t) => acc + area(t), 0) })).sort((x, y) => y.a - x.a);
    const gone = new Set(sized.slice(1).flatMap((x) => x.p));
    const kept: number[] = [];
    for (let t = 0; t < tris.length / 3; t++) if (!gone.has(t)) kept.push(tris[3 * t], tris[3 * t + 1], tris[3 * t + 2]);
    tris = kept;
    // The open edges as they are now: the old ones still on the cloth, and the line's.
    const uses = new Map<number, number>();
    for (let t = 0; t < tris.length; t += 3) for (let e = 0; e < 3; e++) { const k = key(tris[t + e], tris[t + ((e + 1) % 3)]); uses.set(k, (uses.get(k) ?? 0) + 1); }
    edges = edges.filter((e) => uses.get(key(e.path[0], e.path[1])) === 1);
    for (const e of r.edges) if (uses.get(key(e[0], e[1])) === 1) edges.push({ name: line.name, path: e });
  }

  // ---- Seams.
  const front = (p: number[]) => p[1] - centreY(p[2]);
  // The surface between front and back: the body's front plane, and along
  // an arm the vertical plane through its line, blended between parts by
  // nearness as the ease is. The body's plane alone left a forearm turned
  // forward of it a closed tube.
  // Negative to the front, on either arm: the plane's normal turns with the
  // arm's own side (left as the tangent gave it, the right arm's was the
  // left's reversed, and the blend closed a loop round that sleeve).
  // Which side of a limb a point is, front or back, and whether under it: by
  // the way it lies off the line carried back to the root, where the pose has
  // not turned it, so a sleeve's seams are cut in the same place however the
  // arm is posed (by the posed line, an underarm seam over a bent elbow ran 2%
  // longer at 80 degrees than at 15).
  const offRoot = (limb: FormLimb, p: number[]) => { const c = limb.path.closest(p, limb.length + 0.2); return limb.path.carry([p[0] - c.p[0], p[1] - c.p[1], p[2] - c.p[2]], c.s, 0); };
  const limbPlane = (limb: FormLimb, p: number[]) => { const t = limb.path.tangent(0), l = Math.hypot(t[0], t[1]), side = Math.sign(limb.path.at(0)[0]) || 1; if (l < 0.2) return front(p); const v = offRoot(limb, p); return (side * (v[0] * -t[1] + v[1] * t[0])) / l; };
  // Under the limb and its front, square to its line at the root: what a seam's angle round it is told by.
  const rootRound = (limb: FormLimb) => {
    const t0 = limb.path.tangent(0), tl = Math.hypot(t0[0], t0[1], t0[2]) || 1, t = t0.map((x) => x / tl);
    const unit = (v: number[]) => { const l = Math.hypot(v[0], v[1], v[2]) || 1; return v.map((x) => x / l); };
    const dn = unit([t[2] * t[0], t[2] * t[1], t[2] * t[2] - 1]);
    const f0 = [t[1] * t[0], t[1] * t[1] - 1, t[1] * t[2]], fd = f0[0] * dn[0] + f0[1] * dn[1] + f0[2] * dn[2];
    return [dn, unit([f0[0] - fd * dn[0], f0[1] - fd * dn[1], f0[2] - fd * dn[2]])];
  };
  const underLimb = (limb: FormLimb, p: number[]) => { const t = limb.path.tangent(0), v = offRoot(limb, p); return v[2] - t[2] * (v[0] * t[0] + v[1] * t[1] + v[2] * t[2]) < 0; };
  const frontOf = (c: PartCover, p: number[]) => {
    if (c.web) {
      const limb = limbs[c.web.limb];
      const u = Math.min(1, Math.max(0, alongLimb(c.web.limb, p) / Math.max(1e-3, c.web.along)));
      const w = u * u * (3 - 2 * u);
      return front(p) * (1 - w) + limbPlane(limb, p) * w;
    }
    const limb = limbOf(c.part), leg = posedLegs.get(c.part);
    return limb && limb.name.startsWith('arm') ? limbPlane(limb, p) : front(leg ? straightOn(leg, p) : p);
  };
  const frontBlend = (p: number[]) => {
    let dmin = Infinity;
    // Each part's distance read exactly where it counts, as the surface's is: off the grid, the seam moved with it.
    const g = plan.covers.map((c) => sampleGrid(grid, sdf.get(c.part)!, p)), gmin = Math.min(...g);
    const ds = g.map((v, i) => { const d = v < gmin + EXACT_WEIGH ? partDist(i, p[0], p[1], p[2], v) : v; dmin = Math.min(dmin, d); return d; });
    let ws = 0, fs = 0;
    plan.covers.forEach((c, i) => { const w = Math.exp(-(ds[i] - dmin) / BLEND); if (w < 1e-3) return; ws += w; fs += w * frontOf(c, p); });
    return fs / ws;
  };
  // Darts for what the sculpting made that cannot lie flat (sculptDarts), after the plan's own.
  const sculpted = new Map<string, number>();
  if (sculpt.most > 0) {
    const reach = Math.max(...sculptDabs(draft.sculpt, form).map((d) => d.radius));
    const taken = plan.seams.flatMap((sm) => (sm.kind === 'dart' ? [sm.apex.point] : []));
    const live = (p: number[]) => sculpt.at([p[0], p[1], p[2] - sinkAt(p)]) > 0.25 * sculpt.most;
    const symmetric = (draft.sculpt ?? []).every((d) => d.mirror !== false);
    for (const line of sculptDarts(points, tris, live, reach, taken, symmetric)) { plan.seams.push({ kind: 'dart', ...line }); sculpted.set(line.name, reach); }
  }
  let seams: GarmentShell['seams'] = slits.map((e) => ({ ...e, open: true }));
  for (const sm of plan.seams) {
    // Topological panel membership from seams already cut: once a boundary seam
    // (such as an armhole) partitions the mesh into discrete components, subsequent
    // seams restrict themselves to their target component(s) topologically rather
    // than re-querying continuous SDFs near seam junctions.
    const curPanels = splitPanels(points.length, tris, seams.map((s) => s.path));
    const triPart: Part[] = new Array(tris.length / 3);
    const triFront: boolean[] = new Array(tris.length / 3);
    for (const p of curPanels) {
      const votes = new Map<Part, number>();
      const c = [0, 0, 0];
      for (const t of p) for (let q = 0; q < 3; q++) { const pt = points[tris[3 * t + q]]; for (let k = 0; k < 3; k++) c[k] += pt[k] / (3 * p.length); }
      const step = Math.max(1, Math.floor(p.length / 60));
      for (let i = 0; i < p.length; i += step) {
        const t = p[i];
        const pt = [0, 1, 2].map((k) => (points[tris[3 * t]][k] + points[tris[3 * t + 1]][k] + points[tris[3 * t + 2]][k]) / 3);
        const part = nearest(pt);
        votes.set(part, (votes.get(part) ?? 0) + 1);
      }
      const part = [...votes].sort((a, b) => b[1] - a[1])[0]?.[0] ?? parts[0];
      const leg = posedLegs.get(part), sc = leg ? straightOn(leg, c) : c, isFront = sc[1] < centreY(sc[2]);
      for (const t of p) { triPart[t] = part; triFront[t] = isFront; }
    }
    const inParts = (list: Part[], t: number) => list.includes(triPart[t]);

    const locked = new Set<number>();
    for (const s of seams) { locked.add(s.path[0]); locked.add(s.path[1]); }
    for (const e of edges) { locked.add(e.path[0]); locked.add(e.path[1]); }

    const runSeam = (name: string, f: (p: number[]) => number, where: (c: number[], corners: number[][], t: number) => boolean, open?: boolean, ends?: ((p: number[]) => number)[], middle = false) => {
      lineFn(name, f);
      for (const e of ends ?? []) lineEnd(name, e);
      const r = splitAlong(points, tris, f, where, locked);
      (middle ? middleNames : offMiddle).add(name);
      tris = r.tris;
      seams = carryThrough(seams, r.split);
      edges = carryThrough(edges, r.split);
      for (const e of r.edges) seams.push({ name, path: e, ...(open ? { open: true } : {}) });
    };

    switch (sm.kind) {
      case 'frontBack':
        runSeam('side', frontBlend, (_, __, t) => inParts(sm.on, t));
        break;
      case 'centre':
        runSeam('centre', (p) => p[0], () => true, false, undefined, true);
        break;
      case 'frontOpening': {
        const limb = sm.on.length === 1 ? limbOf(sm.on[0]) : null;
        runSeam(
          'opening',
          (p) => (limb ? p[0] - limb.section(Math.min(limb.length, Math.max(0, alongLimb(sm.on[0], p)))).c[0] : p[0]),
          (c, _, t) => inParts(sm.on, t) && (triFront[t] || c[1] < (limb ? limb.section(Math.min(limb.length, Math.max(0, alongLimb(sm.on[0], c)))).c[1] : centreY(c[2]))),
          true,
          undefined,
          !limb || sm.on[0] === 'head',
        );
        break;
      }
      case 'partBoundary': {
        const limb = limbs[sm.b], side = Math.sign(limb.path.at(0)[0]);
        // Where the two parts are as near, each read exactly: off the grid, a crease's line moved with it.
        const ia = plan.covers.findIndex((c) => c.part === sm.a), ib = plan.covers.findIndex((c) => c.part === sm.b);
        const exactOf = (i: number, part: Part, p: number[]) => { const g = sampleGrid(grid, sdf.get(part)!, p); return i >= 0 ? partDist(i, p[0], p[1], p[2], g) : g; };
        // Carried out to a plane (a raglan's): b's beyond it too.
        const by = sm.beyond, past = (p: number[]) => (by ? (p[0] - by.point[0]) * by.normal[0] + (p[1] - by.point[1]) * by.normal[1] + (p[2] - by.point[2]) * by.normal[2] : -Infinity);
        runSeam(sm.name, (p) => Math.max(exactOf(ia, sm.a, p) - exactOf(ib, sm.b, p), past(p)), (p) => Math.sign(p[0]) === side && alongLimb(sm.b, p) < sm.within * limb.length);
        break;
      }
      case 'alongLimb': {
        const limb = limbs[sm.limb];
        if (sm.angle === undefined) {
          // Not on past the limb's root above it: a raglan's top, round the shoulder to the neckline, is not under the arm.
          runSeam(sm.name, (p) => limbPlane(limb, p), (c, _, t) => triPart[t] === sm.limb && (sm.over || (underLimb(limb, c) && (alongLimb(sm.limb, c) > 1e-3 || c[2] < limb.path.at(0)[2]))));
          break;
        }
        // The half plane `angle` round from under the limb toward its front, at the root.
        const [dn, fr] = rootRound(limb), a = (sm.angle * Math.PI) / 180;
        const out = [0, 1, 2].map((k) => Math.cos(a) * dn[k] + Math.sin(a) * fr[k]), across = [0, 1, 2].map((k) => -Math.sin(a) * dn[k] + Math.cos(a) * fr[k]);
        const dot = (u: number[], w: number[]) => u[0] * w[0] + u[1] * w[1] + u[2] * w[2];
        runSeam(sm.name, (p) => dot(offRoot(limb, p), across), (c, _, t) => triPart[t] === sm.limb && dot(offRoot(limb, c), out) > 0);
        break;
      }
      case 'roundLimb': {
        // Evenly round the garment's opening (a hat's band), by length along
        // it, not by angle: a head reaches further in front of its axis than
        // behind, and by angle the front gores were half as wide again as the
        // back ones at the band. Each seam is a half plane out from the axis,
        // all meeting there: points evenly along an edge that is not round are
        // not opposite each other.
        const limb = limbs[sm.limb];
        const at = (p: number[]) => limb.section(Math.min(limb.length, Math.max(0, alongLimb(sm.limb, p))));
        const comp = (p: number[], sec: LimbSectionAt, a: number, b: number) => [0, 1, 2].reduce((acc, q) => acc + (p[q] - sec.c[q]) * (a * sec.side[q] + b * sec.up[q]), 0);
        const angOf = (p: number[]) => { const sec = at(p), a = Math.atan2(comp(p, sec, 0, 1), comp(p, sec, 1, 0)); return a < 0 ? a + 2 * Math.PI : a; };
        // The opening: the longest edge round it (a hole cut in it, a strap's, is shorter).
        let ring: number[][] = [];
        for (const loop of boundaryLoops(points.length, tris)) {
          const pts = loop.map((i) => points[i]);
          const len = pts.reduce((acc, q, k) => acc + Math.hypot(...[0, 1, 2].map((c) => q[c] - pts[(k + 1) % pts.length][c]) as [number, number, number]), 0);
          const best = ring.reduce((acc, q, k) => acc + Math.hypot(...[0, 1, 2].map((c) => q[c] - ring[(k + 1) % ring.length][c]) as [number, number, number]), 0);
          if (len > best) ring = pts;
        }
        // Without one (a closed tube), a section of the limb halfway along.
        if (ring.length < 8) {
          const sec = limb.section(limb.length / 2);
          ring = Array.from({ length: 96 }, (_, i) => { const a = (2 * Math.PI * i) / 96, q = sec.shape ? sec.shape(a) : [Math.cos(a) * sec.w, Math.sin(a) * sec.h]; return [0, 1, 2].map((c) => sec.c[c] + q[0] * sec.side[c] + q[1] * sec.up[c]); });
        }
        // Run it the way the angle grows, from where it crosses angle 0 (the limb's side).
        const angs = ring.map(angOf);
        let turn = 0;
        for (let k = 0; k < angs.length; k++) { let d = angs[(k + 1) % angs.length] - angs[k]; if (d > Math.PI) d -= 2 * Math.PI; if (d < -Math.PI) d += 2 * Math.PI; turn += d; }
        if (turn < 0) { ring.reverse(); angs.reverse(); }
        let start = 0;
        for (let k = 0; k < angs.length; k++) if (angs[k] - angs[(k + 1) % angs.length] > Math.PI) { start = (k + 1) % angs.length; break; }
        const m = ring.length, order = Array.from({ length: m + 1 }, (_, k) => ring[(start + k) % m]);
        const arc = [0];
        for (let k = 1; k <= m; k++) arc.push(arc[k - 1] + Math.hypot(...[0, 1, 2].map((c) => order[k][c] - order[k - 1][c]) as [number, number, number]));
        const reachPole = sm.n === 2;
        for (let k = 0; k < sm.n; k++) {
          const want = (arc[m] * k) / sm.n;
          let i = 1;
          while (i < m && arc[i] < want) i++;
          const f = (want - arc[i - 1]) / Math.max(1e-12, arc[i] - arc[i - 1]);
          const ang = angOf([0, 1, 2].map((c) => order[i - 1][c] + f * (order[i][c] - order[i - 1][c])));
          runSeam(
            `seam${k + 1}`,
            (p) => comp(p, at(p), -Math.sin(ang), Math.cos(ang)),
            reachPole
              ? (c, corners) => corners.some((q) => comp(q, at(q), Math.cos(ang), Math.sin(ang)) > 0) && comp(c, at(c), Math.cos(ang), Math.sin(ang)) > -0.02
              : (c, corners) => corners.some((q) => comp(q, at(q), Math.cos(ang), Math.sin(ang)) > 0) && comp(c, at(c), Math.cos(ang), Math.sin(ang)) > -0.006,
          );
        }
        break;
      }
      case 'limbRing':
        runSeam(sm.name, (p) => alongLimb(sm.limb, p) - sm.s, (_, __, t) => triPart[t] === sm.limb);
        break;
      case 'limbDart': {
        // Round the limb at s, over the quarter between the seam under it and
        // its point (`toward`): told by the way each point lies off the line
        // carried back to the root, where the pose has not turned it.
        const limb = limbs[sm.limb];
        const towardVal = (c: number[]) => { const v = offRoot(limb, c); return v[0] * sm.toward[0] + v[1] * sm.toward[1] + v[2] * sm.toward[2]; };
        const underVal = (c: number[]) => { const t = limb.path.tangent(0), v = offRoot(limb, c); return v[2] - t[2] * (v[0] * t[0] + v[1] * t[1] + v[2] * t[2]); };
        const quarter = (c: number[]) => towardVal(c) > 0 && underVal(c) < 0;
        runSeam(sm.name, (p) => alongLimb(sm.limb, p) - sm.s, (c, _, t) => triPart[t] === sm.limb && quarter(c), false, [towardVal, underVal]);
        break;
      }
      case 'plane': {
        // Through the middle, square to it (a centre-back seam): along x itself.
        const middle = sm.point[0] === 0 && sm.normal[0] !== 0 && sm.normal[1] === 0 && sm.normal[2] === 0, sx = Math.sign(sm.normal[0]);
        runSeam(sm.name, middle ? (p) => sx * p[0] : (p) => planeDist(sm, straightened(p)), (c, _, t) => inPlaneMask(sm, straightened(c), triFront[t], c, triPart[t]), sm.open, undefined, middle);
        break;
      }
      case 'curve': {
        const lines = [...seams, ...edges];
        const curve = surfaceCurve(liftCurve(sm.line), points, tris, lines.flatMap((x) => x.path.map((i) => points[i])));
        if (!curve) {
          shellWarnings.push(`curves '${sm.line.name}' (${sm.line.kind}): could not be projected onto the garment surface.`);
          break;
        }
        if ((curve.minControlDist ?? 0) > CURVE_MISS_M) {
          shellWarnings.push(`curves '${sm.line.name}' (${sm.line.kind}): control points missed all garment panels (nearest surface ${Math.round((curve.minControlDist ?? 0) * 1000)} mm away).`);
        }
        const slit = curveSlit(curve), middle = drawnOnMiddle(sm.line);
        const beforeCount = seams.filter((x) => x.name === sm.line.name).length;
        runSeam(sm.line.name, middle ? middleCut(slit.f, curve.path) : slit.f, (c, corners) => slit.where(c, corners), sm.line.kind === 'open', undefined, middle);
        // What ran on past a seam it was drawn to, off again.
        const anchored = new Set<number>();
        for (const x of seams) if (x.name !== sm.line.name) for (const i of x.path) anchored.add(i);
        for (const x of edges) for (const i of x.path) anchored.add(i);
        const drop = trimOvershoot(seams.filter((x) => x.name === sm.line.name).map((x) => x.path as [number, number]), anchored, points);
        if (drop.size) seams = seams.filter((x) => x.name !== sm.line.name || !drop.has(x.path[0] < x.path[1] ? `${x.path[0]},${x.path[1]}` : `${x.path[1]},${x.path[0]}`));
        const afterCount = seams.filter((x) => x.name === sm.line.name).length;
        if (afterCount <= beforeCount) {
          shellWarnings.push(`curves '${sm.line.name}' (${sm.line.kind}): produced zero split edges on the garment.`);
        }
        break;
      }
      case 'dart': {
        // A sculpted dome's dart, not where a seam already runs within its
        // reach: the seam takes the shaping up, as a hat's gores do (a cap's
        // front cut each front gore in three for 1% less strain).
        const reachOf = sculpted.get(sm.name);
        if (reachOf !== undefined) {
          const a = sm.apex.point, r2 = reachOf * reachOf;
          if (seams.some((x) => x.path.some((i) => { const q = points[i]; return (q[0] - a[0]) ** 2 + (q[1] - a[1]) ** 2 + (q[2] - a[2]) ** 2 < r2; }))) break;
        }
        // Slit from its apex along its line, through the panel it lies in.
        const lines = () => [...seams, ...edges].map((x) => x.path);
        let slit = dartSlit(sm, points, tris, curPanels, lines());
        if (!slit) break;
        // Its ends exactly where they are, not where a triangle the line
        // crosses happens to end: a point of the mesh put at each end it has
        // (its point, a double-ended dart's back end, a given length; a
        // corner within a quarter of an edge moved there, else the edge or the
        // triangle split round it, so no needle is made), and the slit cut
        // between. Ended on a triangle, a sleeve cap's dart came out 6 mm
        // shorter or longer with the pose; cut square across its line at the
        // end instead, needles at the point flattened a skirt's back at 1.49%
        // against 1.30%.
        for (const end of [slit.from, slit.to]) {
          const at = slit && Number.isFinite(end) ? slit.on(end) : null;
          if (!at) continue;
          const r = insertPoint(points, tris, at.p, at.tri, locked);
          tris = r.tris;
          seams = carryThrough(seams, r.split);
          edges = carryThrough(edges, r.split);
          slit = dartSlit(sm, points, tris, splitPanels(points.length, tris, lines()), lines());
        }
        if (!slit) break;
        const cut = slit;
        runSeam(sm.name, cut.f, (_, __, t) => cut.tris.has(t));
        break;
      }
    }
  }

  // Pieces let into slits (garmentInserts): each slit opened to its outline laid on the cloth, after the seams it runs along.
  const insertList = garmentInserts(draft, plan.autoInserts);
  let inserts: ShellInsert[] = [];
  if (insertList.length) {
    const r = cutInserts(points, tris, seams, edges, [], insertList, () => {}, shellWarnings, form);
    tris = r.tris; seams = r.seams; edges = r.edges; inserts = r.placed;
  }
  // Cuts leave flat triangles at T-junctions; none may reach the flattening.
  {
    let meanArea = 0;
    for (let t = 0; t < tris.length; t += 3) { const [a, b, c] = [tris[t], tris[t + 1], tris[t + 2]].map((i) => points[i]); const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]]; meanArea += Math.hypot(u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]) / 2; }
    meanArea /= tris.length / 3;
    const r = healFlatTriangles(points, tris, 1e-4 * meanArea);
    tris = r.tris;
    const remapped = (list: GarmentShell['seams']) => carryThrough(list, r.split).map((sm) => ({ ...sm, path: sm.path.map((i) => r.remap[i]) })).filter((sm) => sm.path[0] !== sm.path[1]);
    seams = remapped(seams);
    edges = remapped(edges);
  }
  // An opening cut along a seam already there (down a centre seam) leaves it
  // open: where they share an edge, the open one's. Both kept, the sewn one
  // won and the opening was sewn shut.
  {
    const ek = (p: number[]) => (p[0] < p[1] ? `${p[0]},${p[1]}` : `${p[1]},${p[0]}`);
    const opened = new Set(seams.filter((sm) => sm.open).map((sm) => ek(sm.path)));
    if (opened.size) seams = seams.filter((sm) => sm.open || !opened.has(ek(sm.path)));
  }
  // Every point a cut or a seam made, put back where it belongs: on the
  // garment's surface and on each line it lies on (a corner, on two). Let in
  // along an edge between two points, it lay on the chord, not the surface:
  // across a crease (an armpit) a chord cuts the corner, and the armhole and
  // the seams that meet it were placed a cell's width off, by the grid.
  const divideFins = (): number[] => {
    // No triangle with its corners all on one line: settled onto a line in a
    // plane (a centre seam) it stood in that plane, across the surface, and no
    // half of a shell the same either side could have it. Where two seams
    // meet a line a step apart (a crotch, both legs' inseams on the centre
    // seam), a run of it was cut round all three sides of one: the longest
    // dropped (the line still runs round the other two). Then each such
    // triangle's longest side that is no line's is flipped, or failing that
    // divided, the new point on the surface.
    const key = (a: number, b: number) => (a < b ? `${a},${b}` : `${b},${a}`);
    const runOf = new Map<string, Set<string>>();
    for (const l of [...seams, ...edges]) (runOf.get(key(l.path[0], l.path[1])) ?? runOf.set(key(l.path[0], l.path[1]), new Set()).get(key(l.path[0], l.path[1]))!).add(l.name);
    const drop = new Set<string>();
    for (let t = 0; t < tris.length; t += 3) {
      const ks = [0, 1, 2].map((e) => key(tris[t + e], tris[t + ((e + 1) % 3)]));
      const named = ks.map((k) => runOf.get(k));
      if (!named.every(Boolean)) continue;
      for (const n of named[0]!) {
        if (!named[1]!.has(n) || !named[2]!.has(n)) continue;
        const len = (k: string) => { const [a, b] = k.split(',').map(Number); return Math.hypot(points[a][0] - points[b][0], points[a][1] - points[b][1], points[a][2] - points[b][2]); };
        const k = [...ks].sort((x, y) => len(y) - len(x))[0];
        drop.add(`${n}|${k}`);
        runOf.get(k)!.delete(n);
        if (!runOf.get(k)!.size) runOf.delete(k);
      }
    }
    // A line's last run lying along another line (a cap dart's end let onto
    // its armhole and run along it a step): dropped from the line it ends,
    // which meets the other there instead. Two seams on one edge sew one.
    {
      const deg = new Map<string, number>();
      for (const l of [...seams, ...edges]) for (const q of l.path) deg.set(`${l.name}|${q}`, (deg.get(`${l.name}|${q}`) ?? 0) + 1);
      for (const [k, names] of runOf) {
        if (names.size < 2) continue;
        const [a, b] = k.split(',').map(Number);
        for (const n of [...names]) {
          if (names.size < 2) break;
          if (deg.get(`${n}|${a}`) === 1 || deg.get(`${n}|${b}`) === 1) { drop.add(`${n}|${k}`); names.delete(n); }
        }
      }
    }
    if (drop.size) {
      const keep = (l: { name: string; path: number[] }) => !drop.has(`${l.name}|${key(l.path[0], l.path[1])}`);
      seams = seams.filter(keep);
      edges = edges.filter(keep);
    }
    const onPoint = new Map<number, Set<string>>();
    for (const l of [...seams, ...edges]) for (const q of l.path) (onPoint.get(q) ?? onPoint.set(q, new Set()).get(q)!).add(l.name);
    const owners = new Map<string, number[]>();
    for (let t = 0; t < tris.length; t += 3) for (let e = 0; e < 3; e++) { const k = key(tris[t + e], tris[t + ((e + 1) % 3)]); (owners.get(k) ?? owners.set(k, []).get(k)!).push(t); }
    const split = new Map<string, number>(), claimed = new Set<number>();
    for (let t = 0; t < tris.length; t += 3) {
      const at = [0, 1, 2].map((e) => onPoint.get(tris[t + e]));
      if (!at.every(Boolean) || ![...at[0]!].some((n) => at[1]!.has(n) && at[2]!.has(n))) continue;
      const len = (e: number) => { const P = points[tris[t + e]], Q = points[tris[t + ((e + 1) % 3)]]; return Math.hypot(P[0] - Q[0], P[1] - Q[1], P[2] - Q[2]); };
      const free = [0, 1, 2].filter((e) => !runOf.has(key(tris[t + e], tris[t + ((e + 1) % 3)]))).sort((e, f) => len(f) - len(e));
      if (!free.length) continue;
      const k = key(tris[t + free[0]], tris[t + ((free[0] + 1) % 3)]);
      if ((owners.get(k) ?? []).some((o) => claimed.has(o))) continue;
      // Flipped to the triangle across, if its far corner is off the line: on
      // a line in a plane the fin's own side, divided, divides it in that plane.
      {
        const line = [...at[0]!].filter((n) => at[1]!.has(n) && at[2]!.has(n));
        const x = tris[t + free[0]], y = tris[t + ((free[0] + 1) % 3)], apex = tris[t + ((free[0] + 2) % 3)];
        const t2 = (owners.get(k) ?? []).find((o) => o !== t);
        const d = t2 === undefined ? -1 : [tris[t2], tris[t2 + 1], tris[t2 + 2]].find((q) => q !== x && q !== y)!;
        if (t2 !== undefined && (owners.get(k) ?? []).length === 2 && !line.some((n) => onPoint.get(d)?.has(n)) && !owners.has(key(apex, d))) {
          const nrm = (i: number, j: number, l: number) => { const P = points[i], Q = points[j], R = points[l]; const u = [Q[0] - P[0], Q[1] - P[1], Q[2] - P[2]], v = [R[0] - P[0], R[1] - P[1], R[2] - P[2]]; return [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]]; };
          const was = nrm(tris[t2], tris[t2 + 1], tris[t2 + 2]), n1 = nrm(x, d, apex), n2 = nrm(d, y, apex);
          const dot = (p: number[], q: number[]) => p[0] * q[0] + p[1] * q[1] + p[2] * q[2];
          if (dot(was, n1) > 0 && dot(was, n2) > 0) {
            // Its edges' owners kept as they now are: read as they were, a later
            // flip made the edge this one did again, and two triangles one.
            const unown = (o: number) => { for (let e = 0; e < 3; e++) { const ek = key(tris[o + e], tris[o + ((e + 1) % 3)]), l = owners.get(ek); if (!l) continue; const i = l.indexOf(o); if (i >= 0) l.splice(i, 1); if (!l.length) owners.delete(ek); } };
            const own = (o: number) => { for (let e = 0; e < 3; e++) { const ek = key(tris[o + e], tris[o + ((e + 1) % 3)]); (owners.get(ek) ?? owners.set(ek, []).get(ek)!).push(o); } };
            unown(t); unown(t2);
            tris[t] = x; tris[t + 1] = d; tris[t + 2] = apex;
            tris[t2] = d; tris[t2 + 1] = y; tris[t2 + 2] = apex;
            own(t); own(t2);
            claimed.add(t); claimed.add(t2);
            continue;
          }
        }
      }
      const [a, b] = k.split(',').map(Number), A = points[a], B = points[b];
      const m = [(A[0] + B[0]) / 2, (A[1] + B[1]) / 2, (A[2] + B[2]) / 2];
      let z = m[2] - sinkAt(m);
      z = m[2] - sinkAt([m[0], m[1], z]);
      const u = [m[0], m[1], z];
      ontoExact(u);
      split.set(k, points.length);
      points.push([u[0], u[1], u[2] + sinkAt(u)]);
      for (const o of owners.get(k) ?? []) claimed.add(o);
    }
    if (split.size) {
      const next: number[] = [];
      for (let t = 0; t < tris.length; t += 3) {
        const v = [tris[t], tris[t + 1], tris[t + 2]];
        let e = -1, c = -1;
        for (let q = 0; q < 3; q++) { const hit = split.get(key(v[q], v[(q + 1) % 3])); if (hit !== undefined) { e = q; c = hit; break; } }
        if (e < 0) { next.push(...v); continue; }
        next.push(v[e], c, v[(e + 2) % 3], c, v[(e + 1) % 3], v[(e + 2) % 3]);
      }
      tris = next;
    }
    return [...split.values()];
  };
  divideFins();
  // ---- Drafted the same either side (sameSides): only its left half (+x) is
  // settled, and that half mirrored once settled (below), so the shell is the
  // same either side by construction. Settled whole, the coarse mesh's two
  // halves (triangulated differently) settled apart: a jacket's bust dart met
  // its armhole 16 mm further along on one side than the other, and the shell
  // could not be mirrored. The middle (x = 0) is a line while it settles, so
  // what lies on it stays on it.
  const MIDDLE = '\u0000middle';
  let wholeSegs: { name: string; open: boolean; edge: boolean; mid: number[] }[] | null = null;
  // And every line the same either side, as cut: each line's length off the
  // middle on one side against its image's on the other (armholeL's against
  // armholeR's, a hem's halves against each other). A seam or a curve drawn
  // on one side only has none on the other; the halves of a coarse mesh,
  // triangulated apart, differ by a few per cent (a dart, 182 against 198 mm).
  if (sameSides) {
    const scale = vertexEdgeScale(points.length, tris, points, H);
    const posTol = Math.max(0.025, 1.5 * scale.globalMean);
    if (inserts.length) {
      const midOf = (pi: ShellInsert) => [0, 1, 2].map((c) => (pi.ends[0][c] + pi.ends[1][c]) / 2);
      const lenOf = (pi: ShellInsert) => Math.hypot(pi.ends[0][0] - pi.ends[1][0], pi.ends[0][1] - pi.ends[1][1], pi.ends[0][2] - pi.ends[1][2]);
      for (let i = 0; i < inserts.length; i++) {
        const pi = inserts[i], mi = midOf(pi), li = lenOf(pi);
        if (Math.abs(mi[0]) < Math.max(0.012, 0.5 * scale.globalMean) && Math.abs(pi.ends[0][0] + pi.ends[1][0]) < posTol) continue;
        const hasMate = inserts.some((pj, j) => {
          if (j === i) return false;
          const mj = midOf(pj), lj = lenOf(pj);
          return Math.hypot(mi[0] + mj[0], mi[1] - mj[1], mi[2] - mj[2]) <= posTol && Math.min(li, lj) >= 0.7 * Math.max(li, lj);
        });
        if (!hasMate) { sameSides = false; break; }
      }
    }
    if (sameSides) {
      type SideGroup = {
        side: '+' | '-';
        kind: 'S' | 'O' | 'E';
        edge: boolean;
        name: string;
        len: number;
        cx: number; cy: number; cz: number;
        t00: number; t11: number; t22: number; t01: number; t02: number; t12: number;
      };
      const groups = new Map<string, SideGroup>();
      const addSeg = (side: '+' | '-', kind: 'S' | 'O' | 'E', edge: boolean, name: string, pa: number[], pb: number[]) => {
        const dl = Math.hypot(pa[0] - pb[0], pa[1] - pb[1], pa[2] - pb[2]);
        if (dl < 1e-9) return;
        const k = `${side}|${kind}|${name}`;
        let g = groups.get(k);
        if (!g) {
          g = { side, kind, edge, name, len: 0, cx: 0, cy: 0, cz: 0, t00: 0, t11: 0, t22: 0, t01: 0, t02: 0, t12: 0 };
          groups.set(k, g);
        }
        const sgn = side === '+' ? 1 : -1;
        const mx = sgn * (pa[0] + pb[0]) * 0.5, my = (pa[1] + pb[1]) * 0.5, mz = (pa[2] + pb[2]) * 0.5;
        const tx = (sgn * (pb[0] - pa[0])) / dl, ty = (pb[1] - pa[1]) / dl, tz = (pb[2] - pa[2]) / dl;
        g.len += dl;
        g.cx += dl * mx; g.cy += dl * my; g.cz += dl * mz;
        g.t00 += dl * tx * tx; g.t11 += dl * ty * ty; g.t22 += dl * tz * tz;
        g.t01 += dl * tx * ty; g.t02 += dl * tx * tz; g.t12 += dl * ty * tz;
      };
      const midEps = legsApart ? Math.min(0.5 * rest, 1e-3) : 0.25 * scale.globalMean;
      for (const { l, edge, open } of [...seams.map((s) => ({ l: s, edge: false, open: !!s.open })), ...edges.map((e) => ({ l: e, edge: true, open: false }))]) {
        if (onMiddle(l.name) || l.name === 'centre') continue;
        const pa = points[l.path[0]], pb = points[l.path[1]];
        // On the middle (a centre seam, cut a little off it where it met a locked point), not a side's.
        // When legsApart is active, inner leg walls stand `rest` (~3 mm) off x = 0, so keep midEps strictly below rest.
        if (Math.abs(pa[0] + pb[0]) * 0.5 < midEps) continue;
        const kind: 'S' | 'O' | 'E' = edge ? 'E' : open ? 'O' : 'S';
        if ((pa[0] > 0 && pb[0] < 0) || (pa[0] < 0 && pb[0] > 0)) {
          const u = pa[0] / (pa[0] - pb[0]);
          const pm = [0, pa[1] + u * (pb[1] - pa[1]), pa[2] + u * (pb[2] - pa[2])];
          addSeg(pa[0] > 0 ? '+' : '-', kind, edge, l.name, pa, pm);
          addSeg(pb[0] > 0 ? '+' : '-', kind, edge, l.name, pm, pb);
        } else {
          addSeg(pa[0] + pb[0] >= 0 ? '+' : '-', kind, edge, l.name, pa, pb);
        }
      }
      const other = (name: string) => name.replace(/L(?=\d*$)/, '\u0001').replace(/R(?=\d*$)/, 'L').replace('\u0001', 'R');
      for (const g of groups.values()) {
        const v = g.len;
        const opp = g.side === '+' ? '-' : '+';
        const img = groups.get(`${opp}|${g.kind}|${other(g.name)}`);
        const self = groups.get(`${opp}|${g.kind}|${g.name}`);
        const mate = img && self ? (img.len >= self.len ? img : self) : (img ?? self);
        const w = mate?.len ?? 0;
        if (w === 0) {
          // Never ignore a named seam/dart/curve on one side; only allow sub-edge boundary/junction dust near x = 0.
          const dust = !g.edge ? 0.45 * scale.globalMean : g.name === 'edge' ? 2 * scale.globalMean : 0.45 * scale.globalMean;
          if (v > dust) { sameSides = false; mirrorSkipReason = `groupNoMate ${g.side}|${g.kind}|${g.name} v=${v.toFixed(4)} dust=${dust.toFixed(4)}`; break; }
          continue;
        }
        const minCheck = g.edge ? 2 * scale.globalMean : 0.5 * scale.globalMean;
        const ratioMin = v > 4 * scale.globalMean ? 0.65 : LINE_SAME;
        if (v > minCheck) {
          if (w < ratioMin * v) { sameSides = false; mirrorSkipReason = `groupRatio ${g.side}|${g.kind}|${g.name} v=${v.toFixed(4)} w=${w.toFixed(4)}`; break; }
          const cDist = Math.hypot(g.cx / v - mate!.cx / w, g.cy / v - mate!.cy / w, g.cz / v - mate!.cz / w);
          if (cDist > posTol) { sameSides = false; mirrorSkipReason = `groupCentroid ${g.side}|${g.kind}|${g.name} cDist=${cDist.toFixed(4)} tol=${posTol.toFixed(4)}`; break; }
          if (v > 4 * scale.globalMean && w > 4 * scale.globalMean) {
            const d00 = g.t00 / v - mate!.t00 / w, d11 = g.t11 / v - mate!.t11 / w, d22 = g.t22 / v - mate!.t22 / w;
            const d01 = g.t01 / v - mate!.t01 / w, d02 = g.t02 / v - mate!.t02 / w, d12 = g.t12 / v - mate!.t12 / w;
            const tDiff = Math.sqrt(d00 * d00 + d11 * d11 + d22 * d22 + 2 * (d01 * d01 + d02 * d02 + d12 * d12));
            if (tDiff > 0.55) { sameSides = false; mirrorSkipReason = `groupTangent ${g.side}|${g.kind}|${g.name} tDiff=${tDiff.toFixed(4)}`; break; }
          }
        }
      }
    }
  }
  if (sameSides) {
    const segMid = (l: { path: number[] }) => [0, 1, 2].map((k) => (points[l.path[0]][k] + points[l.path[1]][k]) / 2);
    wholeSegs = [...seams.map((l) => ({ l, edge: false })), ...edges.map((l) => ({ l, edge: true }))].map(({ l, edge }) => ({ name: l.name, open: !!(l as { open?: boolean }).open, edge, mid: segMid(l) })).filter((w) => w.mid[0] < 0);
    // A line drafted on the middle on it exactly, so it is the half's whole
    // (cut through a point of another line, it took that point where it was,
    // up to 5 mm off).
    for (const l of [...seams, ...edges]) if (onMiddle(l.name)) for (const q of l.path) points[q][0] = 0;
    const locked = new Set<number>([...seams, ...edges].flatMap((l) => l.path));
    // Nor a point beside two on the middle: moved onto it, their triangle would lie on it.
    for (let t = 0; t < tris.length; t += 3) {
      const on = [0, 1, 2].filter((q) => Math.abs(points[tris[t + q]][0]) < 1e-9);
      if (on.length === 2) locked.add(tris[t + [0, 1, 2].find((q) => !on.includes(q))!]);
    }
    const r = splitAlong(points, tris, (q) => q[0], () => true, locked);
    seams = carryThrough(seams, r.split);
    edges = carryThrough(edges, r.split);
    const half: number[] = [];
    for (let t = 0; t < r.tris.length; t += 3) {
      const x = [0, 1, 2].map((q) => points[r.tris[t + q]][0]);
      if (x[0] + x[1] + x[2] > 0) half.push(r.tris[t], r.tris[t + 1], r.tris[t + 2]);
    }
    tris = half;
    const inHalf = new Set(tris);
    for (const q of inHalf) if (Math.abs(points[q][0]) < 1e-9) points[q][0] = 0;
    seams = seams.filter((l) => l.path.every((q) => inHalf.has(q)));
    edges = edges.filter((l) => l.path.every((q) => inHalf.has(q)));
    // The middle: each side of the half the whole had a triangle beyond (not
    // an edge of the garment), its points put on x = 0 exactly (the cut lets
    // them in a hair either side).
    const runs = new Set([...seams, ...edges].map((l) => (l.path[0] < l.path[1] ? `${l.path[0]},${l.path[1]}` : `${l.path[1]},${l.path[0]}`)));
    const countIn = (list: number[]) => { const c = new Map<string, number>(); for (let t = 0; t < list.length; t += 3) for (let e = 0; e < 3; e++) { const a = list[t + e], b = list[t + ((e + 1) % 3)], k = a < b ? `${a},${b}` : `${b},${a}`; c.set(k, (c.get(k) ?? 0) + 1); } return c; };
    const inWhole = countIn(r.tris), inHalfCount = countIn(tris);
    for (const [k, n] of inHalfCount) {
      if (n !== 1 || (inWhole.get(k) ?? 0) < 2) continue;
      const [a, b] = k.split(',').map(Number);
      points[a][0] = 0; points[b][0] = 0;
      if (!runs.has(k)) edges.push({ name: MIDDLE, path: [a, b] });
    }
    lineFn(MIDDLE, (q) => q[0]);
  }
  {
    // Where every point was before any of this, to fall back to (below).
    const origin = points.map((p) => p.slice());
    const uncross = (safe: number[][], keep?: Set<number>) => uncrossTo(points, tris, safe, keep);
    // Worked where a point was lifted from (the field's own place), its lines
    // read where it is lifted to (where they were cut): one reading of the
    // field gives both. On the surface of one part, the one nearest, smooth
    // through a crease where the field takes the nearer of two.
    const unlift = (p: number[]) => {
      const px = p[0], py = p[1], pz = p[2];
      fieldPoint(px, py, pz, -1, true);
      let z = pz - (lastSink > 0 ? lastSink : 0);
      fieldPoint(px, py, z, -1, true);
      z = pz - (lastSink > 0 ? lastSink : 0);
      return [px, py, z];
    };
    const lineFnsAt = (p: number[], names: Iterable<string>) => {
      const fns: ((q: number[]) => number)[] = [];
      for (const n of names) {
        const list = lineFns.get(n);
        if (!list?.length) continue;
        // The line it is on by its cut as windowed; outside every window (by a hair), the nearest by its own.
        const by = (f: (q: number[]) => number) => [Math.abs(f(p)), Math.abs((lineExact.get(f) ?? f)(p))];
        let best = list[0], bv = by(list[0]);
        for (const f of list.slice(1)) { const v = by(f); if (v[0] < bv[0] || (v[0] === bv[0] && v[1] < bv[1])) { bv = v; best = f; } }
        const use = lineExact.get(best) ?? best;
        if (!fns.includes(use)) fns.push(use);
      }
      // A line's end on nothing else (a dart's point): there, exactly.
      const only = [...names];
      if (fns.length === 1 && only.length === 1 && endsAt.has(`${only[0]}|${endKey(p)}`)) {
        const list = lineEnds.get(only[0]);
        if (list?.length) { let best = list[0], bv = Math.abs(list[0](p)); for (const f of list.slice(1)) { const v = Math.abs(f(p)); if (v < bv) { bv = v; best = f; } } fns.push(best); }
      }
      return fns.slice(0, 2);
    };
    // Each line's ends (a point on one edge of it only), by place: refreshed with the lines.
    const endKey = (p: number[]) => `${p[0]},${p[1]},${p[2]}`;
    const endsAt = new Set<string>();
    const refreshEnds = () => {
      endsAt.clear();
      const deg = new Map<string, number>();
      for (const l of [...seams, ...edges]) for (const q of l.path) { const k = `${l.name}|${q}`; deg.set(k, (deg.get(k) ?? 0) + 1); }
      for (const [k, n] of deg) if (n === 1) { const [name, q] = k.split('|'); endsAt.add(`${name}|${endKey(points[Number(q)])}`); }
    };
    // Local geometric edge scale per vertex (refreshed after subdivision/merging):
    // trust radii, finite-difference steps, and movement thresholds derive from
    // actual incident triangle edges rather than fixed fractions of global H.
    let vScale = vertexEdgeScale(points.length, tris, points, H);
    const refreshScale = () => { vScale = vertexEdgeScale(points.length, tris, points, H); };
    const mostAt = (q: number) => Math.max(vScale.max[q] ?? vScale.globalMean, vScale.globalMean) * 1.2;
    const fdStepAt = (q: number) => Math.max(1e-3, 0.25 * Math.min(vScale.mean[q] ?? vScale.globalMean, vScale.globalMean));
    // Each run's new middle, the plane halfway between the run's ends it is settled on (cleared once it is).
    const halfway = new Map<number, (q: number[]) => number>();
    /** `p` (lifted) moved onto its part's surface and the lines named, at most `most`, with finite-difference step `fdStep`. */
    const settleOn = (p: number[], names: Iterable<string> | null, most: number, onPart = -1, across?: (q: number[]) => number, fdStep = Math.max(1e-3, 0.25 * vScale.globalMean)) => {
      const fns = names ? lineFnsAt(p, names) : [];
      // A run's new middle: on the plane halfway between its ends too, where its line is on one plane only (two lines meet at a point already).
      if (across && fns.length === 1) fns.push(across);
      const u = unlift(p);
      if (!fns.length && onPart < 0) {
        const u0x = u[0], u0y = u[1], u0z = u[2];
        ontoExact(u);
        const dx = u[0] - u0x, dy = u[1] - u0y, dz = u[2] - u0z;
        const d = Math.hypot(dx, dy, dz);
        if (d > most) { const s = most / d; u[0] = u0x + dx * s; u[1] = u0y + dy * s; u[2] = u0z + dz * s; }
        fieldPoint(u[0], u[1], u[2]);
        p[0] = u[0]; p[1] = u[1]; p[2] = u[2] + Math.max(0, lastSink);
        return;
      }
      fieldPoint(u[0], u[1], u[2]);
      const part = onPart >= 0 ? onPart : names ? lastNearest : -1;
      const along = (only: number) => (q: number[]) => {
        const f0 = fieldPoint(q[0], q[1], q[2], only), up = [q[0], q[1], q[2] + Math.max(0, lastSink)];
        return [f0, ...fns.map((f) => f(up))];
      };
      const u0 = u.slice();
      projectOnto(u, along(part), fdStep, most);
      // Read on the nearest part's own surface, the line may not meet it near
      // the point: under a crotch, a point between the legs is nearest a leg,
      // and the crotch line runs on the cloth under the body. Then on the
      // surface as it is.
      if (part >= 0 && u[0] === u0[0] && u[1] === u0[1] && u[2] === u0[2] && Math.abs(fieldPoint(u[0], u[1], u[2])) > SURFACE_TOL) projectOnto(u, along(-1), fdStep, most);
      fieldPoint(u[0], u[1], u[2]);
      p[0] = u[0]; p[1] = u[1]; p[2] = u[2] + Math.max(0, lastSink);
    };
    const lines = () => {
      const on = new Map<number, Set<string>>();
      for (const l of [...seams, ...edges]) for (const q of l.path) { let set = on.get(q); if (!set) on.set(q, (set = new Set())); set.add(l.name); }
      return on;
    };
    const triNormal = (t: number) => { const [a, b, c] = [tris[t], tris[t + 1], tris[t + 2]].map((q) => points[q]); const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]]; return [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]]; };
    // All moved; then a triangle turned over is righted by evening out the
    // points round it that are on no line (each to the middle of its
    // neighbours, back onto the surface), and only failing that are the
    // line's points it has put back.
    const settleAll = (on: Map<number, Set<string>>, only?: Set<number>) => {
      refreshEnds();
      refreshScale();
      const n0 = new Map<number, number[]>();
      for (let t = 0; t < tris.length; t += 3) n0.set(t, triNormal(t));
      const was = new Map<number, number[]>(), goal = new Map<number, number[]>();
      for (const [q, names] of on) { if (only && !only.has(q)) continue; was.set(q, points[q].slice()); const g = points[q].slice(); settleOn(g, names, mostAt(q), -1, halfway.get(q), fdStepAt(q)); goal.set(q, g); }
      const ring = new Map<number, Set<number>>();
      for (let t = 0; t < tris.length; t += 3) for (let e = 0; e < 3; e++) { const a = tris[t + e], b = tris[t + ((e + 1) % 3)]; for (const [x, y] of [[a, b], [b, a]]) { let r = ring.get(x); if (!r) ring.set(x, (r = new Set())); r.add(y); } }
      // Moved there a share at a time, the points round them on no line
      // evened out after each share and put back on the surface: those
      // beside a line follow it onto its side, and nothing turns over (moved
      // in one go a corner turned a triangle beside it over and was pulled back).
      const near = new Set<number>();
      for (const [q, g] of goal) {
        const w = was.get(q)!;
        if (Math.hypot(g[0] - w[0], g[1] - w[1], g[2] - w[2]) < 0.1 * (vScale.mean[q] ?? H)) continue;
        for (const r of ring.get(q) ?? []) if (!on.has(r)) { near.add(r); for (const r2 of ring.get(r) ?? []) if (!on.has(r2)) near.add(r2); }
      }
      const STEPS = near.size ? 4 : 1;
      for (let st = 1; st <= STEPS; st++) {
        const f = st / STEPS;
        for (const [q, g] of goal) { const w = was.get(q)!, pq = points[q]; pq[0] = w[0] + (g[0] - w[0]) * f; pq[1] = w[1] + (g[1] - w[1]) * f; pq[2] = w[2] + (g[2] - w[2]) * f; }
        for (let it = 0; it < 2; it++) for (const q of near) {
          const rSet = ring.get(q);
          if (!rSet || rSet.size < 3) continue;
          let sx = 0, sy = 0, sz = 0;
          for (const x of rSet) { const px = points[x]; sx += px[0]; sy += px[1]; sz += px[2]; }
          const inv = 1 / rSet.size, p = points[q];
          p[0] = sx * inv; p[1] = sy * inv; p[2] = sz * inv;
          settleOn(p, null, mostAt(q), -1, undefined, fdStepAt(q));
        }
      }
      let panelPart: Map<number, number> | null = null;
      // Turned over: facing against the surface where it lies (its gradient there), not
      // merely against how it faced (a wall of a sharp crease faces well off the chord it replaced).
      const facesOut = (t: number) => {
        const pa = points[tris[t]], pb = points[tris[t + 1]], pc = points[tris[t + 2]];
        const triEdge = Math.max(
          Math.hypot(pb[0] - pa[0], pb[1] - pa[1], pb[2] - pa[2]),
          Math.hypot(pc[0] - pb[0], pc[1] - pb[1], pc[2] - pb[2]),
          Math.hypot(pa[0] - pc[0], pa[1] - pc[1], pa[2] - pc[2]),
        );
        const n = triNormal(t), c = [(pa[0] + pb[0] + pc[0]) / 3, (pa[1] + pb[1] + pc[1]) / 3, (pa[2] + pb[2] + pc[2]) / 3], u = unlift(c), e = Math.max(1e-3, 0.1 * triEdge);
        const g = [0, 1, 2].map((k) => { const a = u.slice(), b = u.slice(); a[k] += e; b[k] -= e; return fieldPoint(a[0], a[1], a[2]) - fieldPoint(b[0], b[1], b[2]); });
        return n[0] * g[0] + n[1] * g[1] + n[2] * g[2] > 0;
      };
      const flipped = () => { const out: number[] = []; for (let t = 0; t < tris.length; t += 3) { const n = triNormal(t), o = n0.get(t)!; if (n[0] * o[0] + n[1] * o[1] + n[2] * o[2] <= 0 && !facesOut(t)) out.push(t); } return out; };
      for (let it = 0; it < 16; it++) {
        const bad = flipped();
        if (!bad.length) return;
        const free = new Set<number>(), alongLine = new Set<number>();
        for (const t of bad) for (let e = 0; e < 3; e++) {
          const q = tris[t + e];
          if (!on.has(q)) free.add(q); else if (on.get(q)!.size === 1) alongLine.add(q);
          for (const r of ring.get(q) ?? []) if (!on.has(r)) free.add(r);
        }
        // On the surface of the part its panel covers (smooth through the
        // crease the panel's seam runs along): put back on the nearer part's,
        // a point across the crease stayed there and its triangle over.
        if (free.size && !panelPart) {
          panelPart = new Map();
          for (const pt of splitPanels(points.length, tris, seams.map((sm) => sm.path))) {
            const votes = new Map<number, number>();
            for (let i = 0; i < pt.length; i += Math.max(1, Math.floor(pt.length / 24))) {
              const t = pt[i], c = [0, 1, 2].map((k) => (points[tris[3 * t]][k] + points[tris[3 * t + 1]][k] + points[tris[3 * t + 2]][k]) / 3), u = unlift(c);
              fieldPoint(u[0], u[1], u[2]);
              votes.set(lastNearest, (votes.get(lastNearest) ?? 0) + 1);
            }
            const part = [...votes].sort((a, b) => b[1] - a[1])[0]?.[0] ?? -1;
            for (const t of pt) for (let e = 0; e < 3; e++) panelPart.set(tris[3 * t + e], part);
          }
        }
        for (const q of it < 6 ? free : []) {
          const r = [...(ring.get(q) ?? [])];
          if (!r.length) continue;
          const p = points[q];
          for (let k = 0; k < 3; k++) p[k] = r.reduce((acc, x) => acc + points[x][k], 0) / r.length;
          settleOn(p, null, mostAt(q), panelPart?.get(q) ?? -1, undefined, fdStepAt(q));
        }
        // A point on one line only slides along it, to the middle of its neighbours on the line, and back onto it.
        for (const q of it < 6 ? alongLine : []) {
          const name = [...on.get(q)!][0], r = [...(ring.get(q) ?? [])].filter((x) => on.get(x)?.has(name));
          if (r.length !== 2) continue;
          const p = points[q];
          for (let k = 0; k < 3; k++) p[k] = (points[r[0]][k] + points[r[1]][k]) / 2;
          settleOn(p, [name], mostAt(q), -1, undefined, fdStepAt(q));
        }
        // Before reverting line vertices off the surface, try flipping non-line
        // diagonals of flipped triangles (e.g. a coarse chord across a concave
        // armpit crease) when both resulting triangles face outward.
        if (it === 6) {
          const lineEdge = new Set<string>();
          for (const l of [...seams, ...edges]) { const [a, b] = l.path; lineEdge.add(a < b ? `${a},${b}` : `${b},${a}`); }
          const ek = (a: number, b: number) => (a < b ? `${a},${b}` : `${b},${a}`);
          const edgeTris = new Map<string, number[]>();
          for (let t = 0; t < tris.length; t += 3) for (let e = 0; e < 3; e++) {
            const k = ek(tris[t + e], tris[t + ((e + 1) % 3)]);
            const list = edgeTris.get(k); if (list) list.push(t); else edgeTris.set(k, [t]);
          }
          const touched = new Set<number>();
          let anyFlip = false;
          for (const t of bad) {
            if (touched.has(t)) continue;
            for (let e = 0; e < 3; e++) {
              const a = tris[t + e], b = tris[t + ((e + 1) % 3)], c = tris[t + ((e + 2) % 3)];
              const k = ek(a, b);
              if (lineEdge.has(k)) continue;
              const pair = edgeTris.get(k);
              if (!pair || pair.length !== 2) continue;
              const t2 = pair[0] === t ? pair[1] : pair[0];
              if (touched.has(t2)) continue;
              let d = -1;
              for (let q = 0; q < 3; q++) { const v = tris[t2 + q]; if (v !== a && v !== b) { d = v; break; } }
              if (d < 0 || d === c || edgeTris.has(ek(c, d))) continue;
              const s1 = [tris[t], tris[t + 1], tris[t + 2]], s2 = [tris[t2], tris[t2 + 1], tris[t2 + 2]];
              tris[t] = a; tris[t + 1] = d; tris[t + 2] = c;
              tris[t2] = d; tris[t2 + 1] = b; tris[t2 + 2] = c;
              if (facesOut(t) && facesOut(t2)) {
                n0.set(t, triNormal(t)); n0.set(t2, triNormal(t2));
                touched.add(t); touched.add(t2); anyFlip = true;
                break;
              }
              tris[t] = s1[0]; tris[t + 1] = s1[1]; tris[t + 2] = s1[2];
              tris[t2] = s2[0]; tris[t2 + 1] = s2[1]; tris[t2 + 2] = s2[2];
            }
          }
          if (anyFlip) continue;
        }
        // Still over, with none of its own points free to even out (or past trying): its line points drawn back halfway, and in the end all the way.
        for (const t of bad) {
          if (it < 6 && [0, 1, 2].some((e) => !on.has(tris[t + e]) || on.get(tris[t + e])!.size === 1)) continue;
          for (let e = 0; e < 3; e++) { const q = tris[t + e], w = was.get(q); if (!w) continue; const f = it >= 14 ? 1 : 0.5; for (let k = 0; k < 3; k++) points[q][k] += (w[k] - points[q][k]) * f; }
        }
      }
    };
    settleAll(lines());
    uncross(origin, new Set(lines().keys()));
    if (stages) stages.push(assertShellStage('settleLines', points, tris));
    // Then each run of a line divided where it bends away from its chord, so
    // it is as long as the line it follows (a cuff, a neckline, an armhole
    // round a few points came out several millimetres short), each new point
    // settled on the line as the others were.
    const TOL = 2.5e-4;
    // After the first pass only the halves of what was divided are looked at again: the rest lay on their lines.
    let fresh: Set<string> | null = null;
    for (let pass = 0; pass < 4; pass++) {
      const before = points.map((p) => p.slice());
      const on = lines(), split = new Map<string, number>(), claimed = new Set<number>(), later: string[] = [];
      const owners = new Map<string, number[]>();
      for (let t = 0; t < tris.length; t += 3) for (let e = 0; e < 3; e++) { const a = tris[t + e], b = tris[t + ((e + 1) % 3)], k = a < b ? `${a},${b}` : `${b},${a}`; const l = owners.get(k); if (l) l.push(t); else owners.set(k, [t]); }
      for (const l of [...seams, ...edges]) {
        const [a, b] = l.path, k = a < b ? `${a},${b}` : `${b},${a}`;
        if (fresh && !fresh.has(k)) continue;
        if (split.has(k)) continue;
        // A triangle of it divided already this pass: looked at again in the next.
        if ((owners.get(k) ?? []).some((t) => claimed.has(t))) { later.push(k); continue; }
        const A = points[a], B = points[b];
        const len = Math.hypot(B[0] - A[0], B[1] - A[1], B[2] - A[2]);
        if (len < 0.004) continue;
        const shared = [...(on.get(a) ?? [])].filter((nm) => on.get(b)?.has(nm));
        const m = [(A[0] + B[0]) / 2, (A[1] + B[1]) / 2, (A[2] + B[2]) / 2], m0 = m.slice();
        // Settled on its line where the plane halfway between the run's ends
        // crosses it: let go along the line, a middle cut across a corner
        // (where a crease meets a wall) slid most of the way to one end, or
        // past it, and the line divided there doubled back on itself.
        const ux = (B[0] - A[0]) / len, uy = (B[1] - A[1]) / len, uz = (B[2] - A[2]) / len;
        const across = (q: number[]) => (q[0] - m0[0]) * ux + (q[1] - m0[1]) * uy + (q[2] - m0[2]) * uz;
        const localMidMost = Math.max(len, vScale.globalMean);
        settleOn(m, shared.length ? shared : [l.name], localMidMost, -1, across, Math.max(1e-3, 0.25 * Math.min(len, vScale.globalMean)));
        // Off its line by more than a point may move (a corner in the line, cut across): divided all the same.
        const stuck = m[0] === m0[0] && m[1] === m0[1] && m[2] === m0[2] && Math.abs(fieldPoint(...unlift(m0) as [number, number, number])) > TOL;
        const off = Math.hypot(m[0] - m0[0], m[1] - m0[1], m[2] - m0[2]);
        if (!stuck && off <= TOL) continue;
        // Not a tooth (a frayed hem's points, sharper than its triangles): divided, its point pulled out past its neighbours, and the triangles beside it crossed.
        if (off > SPIKE * len) continue;
        split.set(k, points.length);
        halfway.set(points.length, across);
        points.push(m0);
        origin.push(m0.slice());
        before.push(m0.slice());
        for (const t of owners.get(k) ?? []) claimed.add(t);
      }
      if (!split.size) break;
      const next: number[] = [];
      for (let t = 0; t < tris.length; t += 3) {
        const v = [tris[t], tris[t + 1], tris[t + 2]];
        let e = -1, c = -1;
        for (let q = 0; q < 3; q++) { const a = v[q], b = v[(q + 1) % 3], hit = split.get(a < b ? `${a},${b}` : `${b},${a}`); if (hit !== undefined) { e = q; c = hit; break; } }
        if (e < 0) { next.push(...v); continue; }
        // One split edge a triangle at a time (claimed above), so both sides of an edge split together.
        const a = v[e], b = v[(e + 1) % 3], o = v[(e + 2) % 3];
        next.push(a, c, o, c, b, o);
      }
      tris = next;
      seams = carryThrough(seams, split);
      edges = carryThrough(edges, split);
      // Dividing a run beside a corner can leave a triangle with its corners all on the line: divided too.
      for (const q of divideFins()) { origin.push(points[q].slice()); before.push(points[q].slice()); }
      fresh = new Set(later);
      for (const [k, c] of split) { const [a, b] = k.split(',').map(Number); fresh.add(a < c ? `${a},${c}` : `${c},${a}`); fresh.add(b < c ? `${b},${c}` : `${c},${b}`); }
      settleAll(lines());
      uncross(before, new Set(lines().keys()));
      halfway.clear();
    }
    const divided = points.map((p) => p.slice());
    // Then the triangles round what moved made fair again: thin ones that
    // settling the lines and dividing them left (under a degree, beside a
    // corner) flipped across where that makes both fatter, and the points on
    // no line evened out between their neighbours and put back on the
    // surface. Thin triangles tangled the cloth as it settled, and flattened badly.
    // A run of a line left very short beside a corner (two seams' ends a
    // millimetre apart on the crease they meet at) is one point: the one on
    // fewer lines merged into the other, unless that turns a triangle over.
    {
      const on = lines();
      // A seam vertex spiked sharply off its seam (a hairpin fin where its two
      // neighbours on that seam lie almost on top of each other, leaving a
      // folded fin of opposite-facing triangles along the seam) is pulled back
      // to the midpoint of its two neighbours before short-run merging.
      {
        const lineNbr = new Map<number, Map<string, Set<number>>>();
        for (const l of seams) {
          const [a, b] = l.path;
          for (const [u, v] of [[a, b], [b, a]]) {
            let m = lineNbr.get(u);
            if (!m) lineNbr.set(u, (m = new Map()));
            let s = m.get(l.name);
            if (!s) m.set(l.name, (s = new Set()));
            s.add(v);
          }
        }
        for (const [q, names] of on) {
          const byName = lineNbr.get(q);
          if (!byName) continue;
          for (const name of names) {
            const nbrs = [...(byName.get(name) ?? [])];
            if (nbrs.length !== 2) continue;
            // Only straighten if any other seam meeting at `q` terminates there (T-junction), not a 4-way seam crossing.
            if ([...names].some((other) => other !== name && (byName.get(other)?.size ?? 0) >= 2)) continue;
            const [a, b] = nbrs, p = points[q], pa = points[a], pb = points[b];
            const ux = pa[0] - p[0], uy = pa[1] - p[1], uz = pa[2] - p[2];
            const vx = pb[0] - p[0], vy = pb[1] - p[1], vz = pb[2] - p[2];
            const ul = Math.hypot(ux, uy, uz), vl = Math.hypot(vx, vy, vz);
            if (ul < 1e-9 || vl < 1e-9) continue;
            if ((ux * vx + uy * vy + uz * vz) / (ul * vl) > 0.85) {
              p[0] = (pa[0] + pb[0]) / 2;
              p[1] = (pa[1] + pb[1]) / 2;
              p[2] = (pa[2] + pb[2]) / 2;
              break;
            }
          }
        }
      }
      const sizeAt = new Map<number, number>();
      for (let t = 0; t < tris.length; t += 3) for (let e = 0; e < 3; e++) { const a = tris[t + e], b = tris[t + ((e + 1) % 3)], l = Math.hypot(points[a][0] - points[b][0], points[a][1] - points[b][1], points[a][2] - points[b][2]); sizeAt.set(a, Math.max(sizeAt.get(a) ?? 0, l)); sizeAt.set(b, Math.max(sizeAt.get(b) ?? 0, l)); }
      const lineDeg = new Map<string, number>();
      for (const l of [...seams, ...edges]) for (const q of l.path) { const dk = `${l.name}|${q}`; lineDeg.set(dk, (lineDeg.get(dk) ?? 0) + 1); }
      const isLineEnd = (q: number) => { const s = on.get(q); return !!s && [...s].some((nm) => lineDeg.get(`${nm}|${q}`) === 1); };
      const into = new Map<number, number>();
      const root = (q: number) => { while (into.has(q)) q = into.get(q)!; return q; };
      for (const l of [...seams, ...edges]) {
        const a = root(l.path[0]), b = root(l.path[1]);
        if (a === b) continue;
        const A = points[a], B = points[b], len = Math.hypot(A[0] - B[0], A[1] - B[1], A[2] - B[2]);
        if (len > SHORT_RUN * Math.min(sizeAt.get(a) ?? Infinity, sizeAt.get(b) ?? Infinity)) continue;
        const la = on.get(a)!, lb = on.get(b)!;
        // Merged the way that keeps every line each was on: the one on fewer lines, all of them also the other's.
        // Preserve exact line endpoints (e.g. dart tips settled onto lineEnd): never merge an endpoint into an interior vertex.
        const aEnd = isLineEnd(a), bEnd = isLineEnd(b);
        if (aEnd && bEnd) continue;
        let gone = -1, kept = -1;
        if (la.size === lb.size && [...lb].every((x) => la.has(x))) {
          [gone, kept] = bEnd ? [a, b] : [b, a];
        } else if ([...lb].every((x) => la.has(x)) && !bEnd) {
          [gone, kept] = [b, a];
        } else if ([...la].every((x) => la.size <= lb.size && lb.has(x)) && !aEnd) {
          [gone, kept] = [a, b];
        }
        if (gone < 0) continue;
        // Nor where a run of one line would lie on another's (a sleeve cap's
        // end merged onto its armhole ran along it, two seams on one edge).
        {
          const runKey = (x: number, y: number) => { const a = root(x), b = root(y); return a < b ? `${a},${b}` : `${b},${a}`; };
          const byRun = new Map<string, Set<string>>();
          for (const l2 of [...seams, ...edges]) { const k = runKey(l2.path[0], l2.path[1]); (byRun.get(k) ?? byRun.set(k, new Set()).get(k)!).add(l2.name); }
          const lands = (q: number) => (q === gone ? kept : root(q));
          let onto = false;
          for (const l2 of [...seams, ...edges]) {
            if (!l2.path.some((q) => root(q) === gone)) continue;
            const [a, b] = l2.path.map(lands);
            if (a === b) continue;
            const names = byRun.get(a < b ? `${a},${b}` : `${b},${a}`);
            if (names && [...names].some((n) => n !== l2.name)) { onto = true; break; }
          }
          if (onto) continue;
        }
        // Not over: no triangle round it turned as it moves to the other.
        let over = false;
        for (let t = 0; t < tris.length && !over; t += 3) {
          const v = [root(tris[t]), root(tris[t + 1]), root(tris[t + 2])];
          if (!v.includes(gone) || v.includes(kept)) continue;
          const before = [v[0], v[1], v[2]].map((q) => points[q]), after = v.map((q) => points[q === gone ? kept : q]);
          const nrm = (x: number[][]) => { const u = [x[1][0] - x[0][0], x[1][1] - x[0][1], x[1][2] - x[0][2]], w = [x[2][0] - x[0][0], x[2][1] - x[0][1], x[2][2] - x[0][2]]; return [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]]; };
          const n0 = nrm(before), n1 = nrm(after);
          if (n0[0] * n1[0] + n0[1] * n1[1] + n0[2] * n1[2] <= 0) over = true;
        }
        // Nor where two triangles become one (the link condition: the points
        // beside both are only those across the triangles they share). Merged
        // so, a sleeve's underarm corner kept a triangle twice over, its edges
        // four triangles' each, and the piece could not be laid flat.
        if (!over) {
          const nbr = (q: number) => { const out = new Set<number>(); for (let t = 0; t < tris.length; t += 3) { const v = [root(tris[t]), root(tris[t + 1]), root(tris[t + 2])]; if (v.includes(q)) for (const x of v) if (x !== q) out.add(x); } return out; };
          const shared = new Set<number>();
          for (let t = 0; t < tris.length; t += 3) { const v = [root(tris[t]), root(tris[t + 1]), root(tris[t + 2])]; if (v.includes(gone) && v.includes(kept)) for (const x of v) if (x !== gone && x !== kept) shared.add(x); }
          const ng = nbr(gone), nk = nbr(kept);
          for (const x of ng) if (x !== kept && nk.has(x) && !shared.has(x)) { over = true; break; }
        }
        if (!over) into.set(gone, kept);
      }
      if (into.size) {
        const merged = () => { const kept: number[] = []; for (let t = 0; t < tris.length; t += 3) { const a = root(tris[t]), b = root(tris[t + 1]), c = root(tris[t + 2]); if (a !== b && b !== c && a !== c) kept.push(a, b, c); } return kept; };
        let kept = merged();
        // Not where it puts the cloth through itself (a crotch, folded close): those merges undone.
        for (let round = 0; round < 3 && into.size; round++) {
          const crossed = findCrossings(Float64Array.from(points.flat()), untangleMesh(points.length, Int32Array.from(kept), new Int32Array(0)));
          if (!crossed.length) break;
          const at = new Set<number>();
          for (const c of crossed) for (const q of [c.a, c.b, kept[3 * c.t], kept[3 * c.t + 1], kept[3 * c.t + 2]]) at.add(q);
          let undone = 0;
          for (const [gone, to] of [...into]) if (at.has(root(to)) || at.has(gone)) { into.delete(gone); undone++; }
          if (!undone) break;
          kept = merged();
        }
        tris = kept;
        const relink = (list: GarmentShell['seams']) => list.map((sm) => ({ ...sm, path: sm.path.map(root) })).filter((sm) => sm.path[0] !== sm.path[1]);
        seams = relink(seams);
        edges = relink(edges);
      }
    }
    const onLine = lines();
    const lineEdge = new Set<string>();
    for (const l of [...seams, ...edges]) { const [a, b] = l.path; lineEdge.add(a < b ? `${a},${b}` : `${b},${a}`); }
    for (let round = 0; round < 3; round++) {
      fairFlips(points, tris, lineEdge, onLine);
      refreshScale();
      const ring = new Map<number, Set<number>>();
      for (let t = 0; t < tris.length; t += 3) for (let e = 0; e < 3; e++) { const a = tris[t + e], b = tris[t + ((e + 1) % 3)]; for (const [x, y] of [[a, b], [b, a]]) { let r = ring.get(x); if (!r) ring.set(x, (r = new Set())); r.add(y); } }
      const thin = new Set<number>();
      for (let t = 0; t < tris.length; t += 3) if (minAngle(points, tris, t) < FAIR_ANGLE) for (let e = 0; e < 3; e++) { const q = tris[t + e]; if (!onLine.has(q)) thin.add(q); for (const r of ring.get(q) ?? []) if (!onLine.has(r)) thin.add(r); }
      if (!thin.size) break;
      const n0 = new Map<number, number[]>(), trisOf = new Map<number, number[]>();
      for (let t = 0; t < tris.length; t += 3) { n0.set(t, triNormal(t)); for (let e = 0; e < 3; e++) { const l = trisOf.get(tris[t + e]); if (l) l.push(t); else trisOf.set(tris[t + e], [t]); } }
      for (const q of thin) {
        const r = [...(ring.get(q) ?? [])];
        if (r.length < 3) continue;
        const p = points[q], was = p.slice();
        for (let k = 0; k < 3; k++) p[k] = r.reduce((acc, x) => acc + points[x][k], 0) / r.length;
        settleOn(p, null, mostAt(q), -1, undefined, fdStepAt(q));
        // Not if it turns a triangle round it over.
        let over = false;
        for (const t of trisOf.get(q) ?? []) { const n = triNormal(t), o = n0.get(t)!; if (n[0] * o[0] + n[1] * o[1] + n[2] * o[2] <= 0) { over = true; break; } }
        if (over) { p[0] = was[0]; p[1] = was[1]; p[2] = was[2]; }
      }
    }
    // Flipped fair or merged, a triangle can again have its corners all on one line: divided.
    divideFins();
    // Nothing put through the cloth by evening the thin triangles out either.
    uncross(divided);
    if (stages) stages.push(assertShellStage('fairAndMerge', points, tris));
  }
  // The settled half and its mirror image: a point on the middle is both
  // halves'; each line off it mirrored, named as the line the whole shell had
  // there before it was halved (armholeL's image armholeR).
  if (wholeSegs) {
    const isMiddle = (l: { name: string }) => l.name === MIDDLE;
    const axis = new Set<number>();
    for (const l of [...seams, ...edges]) if (isMiddle(l) || onMiddle(l.name)) for (const q of l.path) axis.add(q);
    // A point settled over the middle (by the gap between two legs, closing
    // at the crotch, it was put on the other leg's wall) is put back on its
    // own side: the surface is the same either side, so its image is on it.
    for (const q of new Set(tris)) if (!axis.has(q) && points[q][0] < 0) points[q][0] = -points[q][0];
    // Drop any degenerate flat-on-middle triangles (all 3 vertices on x = 0):
    // mirroring them would produce back-to-back duplicate faces on the mirror plane.
    {
      const keptTris: number[] = [];
      let dropped = false;
      for (let t = 0; t < tris.length; t += 3) {
        const a = tris[t], b = tris[t + 1], c = tris[t + 2];
        if (axis.has(a) && axis.has(b) && axis.has(c)) { dropped = true; continue; }
        keptTris.push(a, b, c);
      }
      if (dropped) {
        tris = keptTris;
        const inKept = new Set(tris);
        seams = seams.filter((l) => l.path.every((q) => inKept.has(q)));
        edges = edges.filter((l) => l.path.every((q) => inKept.has(q)));
      }
    }
    const twin = new Map<number, number>();
    for (const q of new Set(tris)) {
      if (axis.has(q)) { points[q][0] = 0; twin.set(q, q); continue; }
      twin.set(q, points.length);
      points.push([-points[q][0], points[q][1], points[q][2]]);
    }
    const n = tris.length;
    for (let t = 0; t < n; t += 3) tris.push(twin.get(tris[t])!, twin.get(tris[t + 2])!, twin.get(tris[t + 1])!);
    const mirrorLines = <L extends { name: string; path: number[]; open?: boolean }>(list: L[], edge: boolean): L[] => {
      const kept = list.filter((l) => !isMiddle(l));
      const votes = new Map<string, Map<string, number>>(), images: L[] = [];
      for (const l of kept) {
        if (l.path.every((q) => axis.has(q))) continue;
        const path = [twin.get(l.path[1])!, twin.get(l.path[0])!];
        const m = [0, 1, 2].map((k) => (points[path[0]][k] + points[path[1]][k]) / 2);
        // Where two lines share a run (an armhole and the cap sewn to it), its
        // own name's other side first, then its own name.
        const swapped = l.name.replace(/L(?=\d*$)/, '\u0001').replace(/R(?=\d*$)/, 'L').replace('\u0001', 'R');
        let best = '', bd = Infinity, rank = 3;
        for (const w of wholeSegs!) {
          if (w.edge !== edge || w.open !== !!l.open) continue;
          const d = (w.mid[0] - m[0]) ** 2 + (w.mid[1] - m[1]) ** 2 + (w.mid[2] - m[2]) ** 2;
          const r = w.name === swapped ? 0 : w.name === l.name ? 1 : 2;
          if (d < bd - 1e-12 || (Math.abs(d - bd) <= 1e-12 && r < rank)) { bd = d; best = w.name; rank = r; }
        }
        const v = votes.get(l.name) ?? votes.set(l.name, new Map()).get(l.name)!;
        if (best) v.set(best, (v.get(best) ?? 0) + 1);
        images.push({ ...l, path });
      }
      const nameOf = new Map([...votes].map(([nm, v]) => [nm, [...v].sort((a, b) => b[1] - a[1])[0]?.[0] ?? nm]));
      return [...kept, ...images.map((l) => ({ ...l, name: nameOf.get(l.name) ?? l.name }))];
    };
    seams = mirrorLines(seams, false);
    edges = mirrorLines(edges, true);
  }
  // Lines drawn only to mark (GarmentCurve kind 'line'): kept by name, not seams to part the panels at.
  const markNames = new Set(shellLines(draft.curves, form).filter((l) => l.kind === 'line').map((l) => l.name));
  const marks = seams.filter((sm) => markNames.has(sm.name)).map(({ name, path }) => ({ name, path }));
  seams = seams.filter((sm) => !markNames.has(sm.name));

  // ---- Panels, named for where they are, as the part they cover says:
  // front and back (and which side), a sleeve (upper and lower past a ring), gores.
  const rings = new Map<Part, number>(), pieced = new Set<Part>();
  for (const sm of plan.seams) if (sm.kind === 'limbRing') rings.set(sm.limb, sm.s); else if (sm.kind === 'alongLimb' && sm.angle !== undefined) pieced.add(sm.limb);
  let panelTris = splitPanels(points.length, tris, seams.map((sm) => sm.path));
  // Absorb corner slivers across non-open seam edges: where seams cross near
  // a point (a crotch, four panels meeting) they can box in a scrap. A
  // scrap by area, under 1% of the largest panel: triangles are sized by
  // curvature, so a count says nothing of size.
  const triArea = (t: number) => {
    const a = points[tris[3 * t]], b = points[tris[3 * t + 1]], c = points[tris[3 * t + 2]];
    const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    return Math.hypot(u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]) / 2;
  };
  const panelArea = panelTris.map((p) => p.reduce((acc, t) => acc + triArea(t), 0));
  const scrapUnder = 0.01 * Math.max(...panelArea);
  const scrap = panelArea.map((a) => a < scrapUnder);
  if (scrap.some(Boolean)) {
    const triPanel = new Int32Array(tris.length / 3);
    panelTris.forEach((p, idx) => p.forEach((t) => { triPanel[t] = idx; }));
    const edgeTris = new Map<string, number[]>();
    for (let t = 0; t < tris.length / 3; t++) {
      for (let e = 0; e < 3; e++) {
        const a = tris[3 * t + e], b = tris[3 * t + ((e + 1) % 3)];
        const k = a < b ? `${a},${b}` : `${b},${a}`;
        let list = edgeTris.get(k);
        if (!list) { list = []; edgeTris.set(k, list); }
        list.push(t);
      }
    }
    const dissolve = new Set<string>();
    // A speck a cut left touching nothing is not a panel: it goes.
    const specks = new Set<number>();
    for (let idx = 0; idx < panelTris.length; idx++) {
      if (!scrap[idx]) continue;
      // Find the single best neighbouring large panel to absorb this sliver into,
      // so we never dissolve edges to two different large panels and merge them.
      const byNeighbour = new Map<number, string[]>();
      for (const t of panelTris[idx]) {
        for (let e = 0; e < 3; e++) {
          const a = tris[3 * t + e], b = tris[3 * t + ((e + 1) % 3)];
          const k = a < b ? `${a},${b}` : `${b},${a}`;
          for (const ot of edgeTris.get(k) ?? []) {
            const np = triPanel[ot];
            if (np !== idx && !scrap[np]) {
              let list = byNeighbour.get(np);
              if (!list) { list = []; byNeighbour.set(np, list); }
              list.push(k);
            }
          }
        }
      }
      const best = [...byNeighbour.entries()].sort((a, b) => b[1].length - a[1].length)[0];
      if (best) for (const k of best[1]) dissolve.add(k);
      else if (panelTris[idx].every((t) => [0, 1, 2].every((e) => {
        const a = tris[3 * t + e], b = tris[3 * t + ((e + 1) % 3)];
        return (edgeTris.get(a < b ? `${a},${b}` : `${b},${a}`) ?? []).every((ot) => triPanel[ot] === idx);
      })) && panelTris.length > 1) panelTris[idx].forEach((t) => specks.add(t));
    }
    if (specks.size > 0) {
      const kept: number[] = [];
      for (let t = 0; t < tris.length / 3; t++) if (!specks.has(t)) kept.push(tris[3 * t], tris[3 * t + 1], tris[3 * t + 2]);
      tris = kept;
    }
    if (dissolve.size > 0 || specks.size > 0) {
      // Each seam without its dissolved edges, in the runs that are left.
      seams = seams.flatMap((sm) => {
        if (sm.open) return [sm];
        const runs: number[][] = [[sm.path[0]]];
        for (let k = 1; k < sm.path.length; k++) {
          const a = sm.path[k - 1], b = sm.path[k];
          if (dissolve.has(a < b ? `${a},${b}` : `${b},${a}`)) runs.push([b]);
          else runs[runs.length - 1].push(b);
        }
        return runs.filter((r) => r.length > 1).map((path) => ({ ...sm, path }));
      });
      panelTris = splitPanels(points.length, tris, seams.map((sm) => sm.path));
    }
  }
  // Each panel named for what it covers; panels that would share a name (a
  // front split by an opening, a centre seam, princess lines) by their side,
  // the one across the middle keeping the name; any still alike, numbered.
  const named = panelTris.map((p) => {
    const c = [0, 0, 0], votes = new Map<Part, number>();
    for (const t of p) for (let q = 0; q < 3; q++) { const pt = points[tris[3 * t + q]]; for (let k = 0; k < 3; k++) c[k] += pt[k] / (3 * p.length); }
    for (let i = 0; i < p.length; i += Math.max(1, Math.floor(p.length / 40))) { const part = nearest(points[tris[3 * p[i]]]); votes.set(part, (votes.get(part) ?? 0) + 1); }
    const part = [...votes].sort((a, b) => b[1] - a[1])[0][0];
    const cover = covers.get(part)!, tag = part.slice(-1);
    const leg = posedLegs.get(part), sc = leg ? straightOn(leg, c) : c, fb = sc[1] < centreY(sc[2]) ? 'front' : 'back';
    const ring = rings.get(part);
    // A sleeve in two pieces: the top sleeve over the arm, the under sleeve beneath it.
    const twoPiece = pieced.has(part) ? (() => { const l = limbOf(part)!, v = offRoot(l, c), dn = rootRound(l)[0]; return v[0] * dn[0] + v[1] * dn[1] + v[2] * dn[2] > 0 ? 'Under' : 'Top'; })() : '';
    const base = cover.names === 'gore' ? 'gore'
      : cover.names === 'sleeve' ? `sleeve${tag}${ring !== undefined ? (alongLimb(part, c) < ring ? 'Upper' : 'Lower') : ''}${twoPiece}`
        : fb;
    const limb = limbOf(part);
    // Up the piece as it is cut: along the limb's drafted line.
    const t = limb ? (draftedLimbs.get(part)?.straight ?? limb.path).tangent(alongLimb(part, c)) : null;
    const upAxis = t ? (t[2] <= 0 ? [-t[0], -t[1], -t[2]] : t) : [0, 0, 1];
    return { base, cx: c[0], cz: c[2], gore: cover.names === 'gore', sideAlways: cover.names === 'frontBackSide', tris: p, upAxis };
  });
  const count = (key: string, list: string[]) => list.filter((n) => n === key).length;
  const bases = named.map((q) => q.base);
  // Told apart by side only where they lie either side (a sleeve, already
  // named for its side, cut in two by a dart is numbered, not sided again).
  const bothSides = (base: string) => { const xs = named.filter((q) => q.base === base && Math.abs(q.cx) >= 0.02).map((q) => q.cx > 0); return xs.includes(true) && xs.includes(false); };
  // A leg's panels always (frontL, backR); and a body's beside one of them (a
  // front cut from the neck down one leg: its other half, mostly body, is
  // frontR, not front).
  const sided = named.map((q) => (!q.gore && (q.sideAlways || (count(q.base, bases) >= 2 && Math.abs(q.cx) >= 0.02 && bothSides(q.base))) ? `${q.base}${q.cx > 0 ? 'L' : 'R'}` : q.base));
  // Numbered from the middle out (a centre back before a side back), gores
  // round; those as far out (both across the middle: a bodice and its skirt)
  // from the top down. Not by the order their triangles come in: settled as
  // a half and mirrored, a dress's bodice and skirt swapped numbers.
  const outFrom = (k: number) => (Math.abs(named[k].cx) < 0.02 ? 0 : Math.abs(named[k].cx));
  const rank = named.map((_, k) => k).sort((a, b) => (named[a].gore ? a - b : outFrom(a) - outFrom(b) || named[b].cz - named[a].cz));
  const used = new Map<string, number>(), number = new Array<number>(named.length);
  for (const k of rank) { const n = (used.get(sided[k]) ?? 0) + 1; used.set(sided[k], n); number[k] = n; }
  const panels = named.map((q, k) => ({ name: q.gore || count(sided[k], sided) > 1 ? `${sided[k]}${number[k]}` : sided[k], tris: q.tris, upAxis: q.upAxis }));
  // What reaches below the floor lies on it, out from the body: a floor-length
  // hem pools, a train spreads out behind; flattened from the unpooled cut.
  // Let down to where it hangs: each point to where it was lifted from (a
  // point a cut made, found as the lift there gives it).
  const lifted = points.map((p) => p.slice());
  // How far each point is let down, by the point (compact() renumbers them):
  // what `hang` reports. Not lifted less cut: the cut is carried onto a
  // limb's drafted line, so that difference is the pose too.
  const letDownBy = new Map<number[], number>();
  for (const p of points) {
    let z = p[2] - sinkAt(p);
    for (let it = 0; it < 4; it++) z = p[2] - sinkAt([p[0], p[1], z]);
    letDownBy.set(p, p[2] - z);
    p[2] = z;
  }
  // Cut as drafted, not as posed: each point over a limb carried, at its
  // distance along it and its offset round it (turned with the line from the
  // root), onto the limb's drafted line; easing in from the root, where the
  // two lines are one. Cut as posed, a sleeve on a bent elbow was seamed
  // across there and changing the pose changed the pattern.
  // Elbow ease: over a joint with room to bend past its drafted line
  // (FormLimb.room), the cloth cut longer along the limb by what bending it
  // that far adds at the cloth's place round the line: the length of its line
  // over the joint on the bent line (`reach`) less on the drafted one, the
  // outside of the bend longer, none taken from the crook; worked in over the
  // stretch of line the bend takes. Flattened that much longer (flattenPanel's
  // lengthen), as a sleeve's back is cut longer than its front and eased in at
  // the elbow; the same pattern whatever the pose.
  const easeOf = new Map<number[], { reach: number[][]; dir: number[] }>();
  // A knit gives over the elbow as it is (as at the cap: garmentFullness.capEase): no ease cut in.
  // Not a sleeve cut on (in one with the bodice, as a kimono's is): cut
  // straight and worn bent, as a real one is. Eased there, the woven long
  // kimono's front lay flat at 5.3-6.1% on an 80 degree elbow, 4.7% without.
  const elbowEased = fab.give < CAP_NEED;
  // The lines a point over a limb is carried between, each turning on the
  // radius the tube round the limb is modelled on (as `limbs`): the posed
  // line, the drafted one, and the one bent to the joint's room. Carried by
  // the form's own sharper turn, a point in the crook (nearer the turn's
  // centre than the cloth stands off) found its distance along the limb
  // bunched, and a sleeve's crook was cut short there.
  const carryLines = new Map<Part, { posed: LimbPath; line: LimbPath; reach?: LimbPath[]; width: number; sharpPosed: LimbPath; radii: number[] } | null>();
  const elbowTables = new Map<Part, { n: number; tables: Float64Array[] }>();
  const buildElbowTable = (l: FormLimb, off: number, paths: LimbPath[], s0: number, s1: number): { n: number; tables: Float64Array[] } => {
    const n = Math.max(0, Math.ceil((s1 - s0) / 0.005)), hs = n ? (s1 - s0) / n : 0;
    const rads = new Float64Array(n + 1);
    for (let k = 0; k <= n; k++) {
      const sq = l.section(s0 + k * hs);
      rads[k] = Math.max(sq.w, sq.h) + off;
    }
    const e0 = [1, 0, 0], e1 = [0, 1, 0], e2 = [0, 0, 1];
    const tables = paths.map((path) => {
      const tbl = new Float64Array((n + 1) * 12);
      for (let k = 0, o = 0; k <= n; k++, o += 12) {
        const q = s0 + k * hs, r = rads[k];
        const c0 = path.at(q), b0 = path.carry(e0, 0, q), b1 = path.carry(e1, 0, q), b2 = path.carry(e2, 0, q);
        tbl[o] = c0[0]; tbl[o + 1] = c0[1]; tbl[o + 2] = c0[2];
        tbl[o + 3] = b0[0] * r; tbl[o + 4] = b0[1] * r; tbl[o + 5] = b0[2] * r;
        tbl[o + 6] = b1[0] * r; tbl[o + 7] = b1[1] * r; tbl[o + 8] = b1[2] * r;
        tbl[o + 9] = b2[0] * r; tbl[o + 10] = b2[1] * r; tbl[o + 11] = b2[2] * r;
      }
      return tbl;
    });
    return { n, tables };
  };
  const arcFromTable = (tbl: Float64Array, n: number, ux: number, uy: number, uz: number): number => {
    let acc = 0;
    let px = tbl[0] + ux * tbl[3] + uy * tbl[6] + uz * tbl[9];
    let py = tbl[1] + ux * tbl[4] + uy * tbl[7] + uz * tbl[10];
    let pz = tbl[2] + ux * tbl[5] + uy * tbl[8] + uz * tbl[11];
    for (let k = 1, o = 12; k <= n; k++, o += 12) {
      const qx = tbl[o] + ux * tbl[o + 3] + uy * tbl[o + 6] + uz * tbl[o + 9];
      const qy = tbl[o + 1] + ux * tbl[o + 4] + uy * tbl[o + 7] + uz * tbl[o + 10];
      const qz = tbl[o + 2] + ux * tbl[o + 5] + uy * tbl[o + 8] + uz * tbl[o + 11];
      acc += Math.hypot(qx - px, qy - py, qz - pz);
      px = qx; py = qy; pz = qz;
    }
    return acc;
  };
  const elbowRadBuf = new Float64Array(256);
  const linesOf = (part: Part, l: FormLimb) => {
    if (!carryLines.has(part)) {
      const c = covers.get(part), line = l.straight ?? l.path;
      const radii = c ? l.path.joints.map((j) => { const sec = l.section(j.at); return Math.max(sec.w, sec.h) + c.off + maxSculptOut + TURN_PAD; }) : null;
      const round = (path: LimbPath) => (radii && path.joints.some((j) => j.bend > 0) ? path.refillet(radii) : path);
      const room = l.room, rad = room && radii ? radii[radii.length - 1] : 0;
      const posed = limbs[part as LimbName]?.path ?? l.path;
      carryLines.set(part, { posed, line: round(line), ...(room ? { reach: room.reach.map(round) } : {}), width: room ? Math.max(room.width, 2 * rad * Math.tan((ELBOW_ROOM * Math.PI) / 360)) : 0, sharpPosed: l.path.sharpened(), radii: radii ?? l.path.joints.map(() => 0) });
    }
    return carryLines.get(part)!;
  };
  /**
   * A point over a limb carried on the form's own line (the one its limb is
   * lofted along, turning on its own radius) from as posed to as drafted:
   * where the shell over it is, exactly, away from a joint. `turn`: how far it
   * is within the cloth's turn of a bent joint (1 within its radius of it
   * along the limb, all round it; nothing TURN_FADE radii past the turn's
   * reach), where it is carried
   * round the cloth's own wider turn instead, so the crook is not bunched.
   */
  const formCarry = (ls: { sharpPosed: LimbPath; radii: number[] }, l: FormLimb, p: number[]) => {
    const P = l.path, D = l.straight ?? l.path, S = ls.sharpPosed, E = 1e-4;
    const cl = P.closest(p, l.length + 0.2), off = [p[0] - cl.p[0], p[1] - cl.p[1], p[2] - cl.p[2]];
    const v = D.carry(P.carry(off, cl.s, 0), 0, cl.s), c = D.at(cl.s);
    let turn = 0;
    S.joints.forEach((jt, j) => {
      const r = ls.radii[j] ?? 0;
      if (!(r > 0) || !(jt.bend > 0)) return;
      const C = S.at(jt.at), din = S.tangent(jt.at - E), dout = S.tangent(jt.at + E);
      const n = [din[0] + dout[0], din[1] + dout[1], din[2] + dout[2]], dir = (p[0] - C[0]) * n[0] + (p[1] - C[1]) * n[1] + (p[2] - C[2]) * n[2] > 0 ? dout : din;
      const along = Math.abs((p[0] - C[0]) * dir[0] + (p[1] - C[1]) * dir[1] + (p[2] - C[2]) * dir[2]);
      const reach = r * Math.max(1, Math.tan((jt.bend * Math.PI) / 360)), far = reach + TURN_FADE * r;
      const ta = Math.max(0, Math.min(1, (far - along) / (far - reach)));
      turn = Math.max(turn, ta * ta * (3 - 2 * ta));
    });
    return { at: [c[0] + v[0], c[1] + v[1], c[2] + v[2]], turn };
  };
  const cut = points.map((p) => {
    // A web is cut as the limb it is strung from (a cut-on sleeve's
    // underarm, as drafted on the straight arm): left as posed, a dolman's
    // web over a bent elbow was cut bent, and its front lay flat at 5.6%.
    const near0 = nearest(p), part = covers.get(near0)?.web?.limb ?? near0;
    const drafted = draftedLimbs.get(part), l = drafted ?? (part === 'skin' || part === 'webL' || part === 'webR' ? undefined : rawLimbs[part]);
    if (!l) return p.slice();
    const ls = linesOf(part, l)!, line = drafted ? ls.line : ls.posed;
    const cl = ls.posed.closest(p, l.length + 0.2);
    const v = drafted ? line.carry(ls.posed.carry([p[0] - cl.p[0], p[1] - cl.p[1], p[2] - cl.p[2]], cl.s, 0), 0, cl.s) : [p[0] - cl.p[0], p[1] - cl.p[1], p[2] - cl.p[2]];
    const c = line.at(cl.s);
    const u = Math.min(1, Math.max(0, cl.s / ((DRAFT_BLEND * form.height) / 1.75))), w = u * u * (3 - 2 * u);
    // Each segment of the limb carried rigid (the upper arm as it is, the
    // forearm turned about the elbow onto its drafted line), and only within
    // the cloth's own turn of a joint (its radius round the line) carried
    // round the turn as above, so the crook is not bunched. Carried round the
    // turn everywhere, a bend of 130 degrees turned on a radius reaching 17 cm
    // up the upper arm, and its cap dart was cut 2 cm further down the arm
    // than straight (the pattern changed with the pose).
    const rigid = drafted ? formCarry(ls, l, p) : null;
    const to = rigid ? [0, 1, 2].map((k) => rigid.at[k] + (c[k] + v[k] - rigid.at[k]) * rigid.turn) : [c[0] + v[0], c[1] + v[1], c[2] + v[2]];
    const at = drafted ? [0, 1, 2].map((k) => p[k] + (to[k] - p[k]) * w) : p.slice();
    // Where it would be with the limb bent to its room: carried from the drafted line onto that one.
    if (elbowEased && l.room && ls.reach && cl.s > l.room.at - ls.width && covers.get(part)?.names !== 'frontBack') {
      // From where it is cut, on the drafted line, and at the distance off it
      // the sleeve is drafted to stand (the limb's own size and the cover's
      // stand-off), not where it is worn: the same whatever the pose (a shell
      // modelled over a bent elbow stands further off its outside).
      const cd = line.closest(at, l.length + 0.2), vd = [at[0] - cd.p[0], at[1] - cd.p[1], at[2] - cd.p[2]], vl = Math.hypot(vd[0], vd[1], vd[2]);
      // Measured on the tube the sleeve is drafted on (the limb's size and the
      // cover's stand-off) at the point's own angle round the line: how much
      // longer that line is over the joint bent to each room than drafted,
      // laid along the line (rigid wherever the limb is: the forearm needs none).
      const t = line.tangent(cd.s), s0 = l.room.at - ls.width, sMax = l.room.at + ls.width, s1 = Math.min(cd.s, sMax);
      const u0 = line.carry(vl > 1e-9 ? [vd[0] / vl, vd[1] / vl, vd[2] / vl] : vd, cd.s, 0);
      const ux = u0[0], uy = u0[1], uz = u0[2];
      const off = covers.get(part)?.off ?? 0;
      if (cd.s >= sMax) {
        let et = elbowTables.get(part);
        if (!et) {
          et = buildElbowTable(l, off, [line, ...ls.reach], s0, sMax);
          elbowTables.set(part, et);
        }
        const base = arcFromTable(et.tables[0], et.n, ux, uy, uz);
        const reachOut: number[][] = new Array(ls.reach.length);
        for (let ri = 0; ri < ls.reach.length; ri++) {
          const by = (arcFromTable(et.tables[ri + 1], et.n, ux, uy, uz) - base) * w;
          reachOut[ri] = [at[0] + t[0] * by, at[1] + t[1] * by, at[2] + t[2] * by];
        }
        easeOf.set(p, { reach: reachOut, dir: t });
      } else {
        const n = Math.max(0, Math.ceil((s1 - s0) / 0.005)), hs = n ? (s1 - s0) / n : 0;
        const rads = n + 1 <= elbowRadBuf.length ? elbowRadBuf : new Float64Array(n + 1);
        for (let k = 0; k <= n; k++) {
          const sq = l.section(s0 + k * hs);
          rads[k] = Math.max(sq.w, sq.h) + off;
        }
        const arc = (path: LimbPath) => {
          let acc = 0;
          const c0 = path.at(s0), cv0 = path.carry(u0, 0, s0), r0 = rads[0];
          let px = c0[0] + cv0[0] * r0, py = c0[1] + cv0[1] * r0, pz = c0[2] + cv0[2] * r0;
          for (let k = 1; k <= n; k++) {
            const q = s0 + k * hs, ck = path.at(q), cvk = path.carry(u0, 0, q), rk = rads[k];
            const qx = ck[0] + cvk[0] * rk, qy = ck[1] + cvk[1] * rk, qz = ck[2] + cvk[2] * rk;
            acc += Math.hypot(qx - px, qy - py, qz - pz);
            px = qx; py = qy; pz = qz;
          }
          return acc;
        };
        const base = arc(line);
        const reachOut: number[][] = new Array(ls.reach.length);
        for (let ri = 0; ri < ls.reach.length; ri++) {
          const by = (arc(ls.reach[ri]) - base) * w;
          reachOut[ri] = [at[0] + t[0] * by, at[1] + t[1] * by, at[2] + t[2] * by];
        }
        easeOf.set(p, { reach: reachOut, dir: t });
      }
    }
    return at;
  });
  // A skirt (`skin` carried below the seat, not cut into trouser legs) keeps its
  // exact standing pattern (`cut`), while its starting 3D placement (`points`)
  // clears posed knees, shins, and feet radially from the hip axis so `settleNow()`
  // drapes the real cut over the legs from outside rather than spawning sliced
  // through a bent knee or wide-stance foot.
  // Track points intentionally moved off the exact fieldPoint===0 surface
  // (posed-skirt leg clearance or floor pooling) so exact surface invariant checks exclude them.
  const offSurfacePts = new Set<number[]>();
  if (skin?.skin?.downTo !== undefined && !covers.has('legL') && !covers.has('legR')) {
    const legGeoms = [meshes.legL?.points, meshes.legR?.points].filter((q): q is number[][] => !!q?.length);
    const posed = (form.kneeBend ?? 0) > 0 || (form.stance ?? 0) !== 0;
    if (posed && legGeoms.length) {
      const N_ANG = 72, DZ = 0.015;
      const zMin = 0, zMax = L.hipZ + 0.02;
      const nZ = Math.max(2, Math.ceil((zMax - zMin) / DZ) + 1);
      const env = new Float64Array(nZ * N_ANG);
      const cyHip = centreY(L.hipZ);
      const clear = Math.max(0.026, rest + 0.020);
      for (const lpts of legGeoms) {
        for (const lp of lpts) {
          if (lp[2] < zMin - 0.03 || lp[2] > zMax + 0.03) continue;
          const dx = lp[0], dy = lp[1] - cyHip, r = Math.hypot(dx, dy);
          if (r < 1e-4) continue;
          const th = Math.atan2(dy, dx), fi = ((th < 0 ? th + 2 * Math.PI : th) / (2 * Math.PI)) * N_ANG;
          const i0 = Math.floor(fi);
          const kz0 = Math.max(0, Math.floor((lp[2] - 0.03 - zMin) / DZ));
          const kz1 = Math.min(nZ - 1, Math.ceil((lp[2] + 0.03 - zMin) / DZ));
          for (let kz = kz0; kz <= kz1; kz++) {
            const zk = zMin + kz * DZ, vz = Math.max(0, 0.03 - Math.abs(lp[2] - zk));
            for (let da = -5; da <= 5; da++) {
              const ia = ((i0 + da) % N_ANG + N_ANG) % N_ANG;
              let dth = Math.abs(th - (2 * Math.PI * ia) / N_ANG);
              if (dth > Math.PI) dth = 2 * Math.PI - dth;
              const pad = clear * Math.cos(Math.min(Math.PI / 2, dth * 2.0));
              if (pad <= 0) continue;
              const want = r * Math.cos(Math.min(Math.PI / 3, dth)) + pad + 0.5 * vz;
              if (want > env[kz * N_ANG + ia]) env[kz * N_ANG + ia] = want;
            }
          }
        }
      }
      // Monotone non-increasing upward so a forward knee tents the skirt down to
      // the floor rather than folding the hem back underneath the shin, then
      // max-buffered + smoothed so peaks never erode below the knee cap.
      for (let kz = nZ - 2; kz >= 0; kz--) {
        for (let ia = 0; ia < N_ANG; ia++) {
          if (env[(kz + 1) * N_ANG + ia] > env[kz * N_ANG + ia]) env[kz * N_ANG + ia] = env[(kz + 1) * N_ANG + ia];
        }
      }
      {
        const peak = Float64Array.from(env);
        for (let pass = 0; pass < 2; pass++) {
          const prev = Float64Array.from(env);
          for (let kz = 0; kz < nZ; kz++) {
            const kzLo = Math.max(0, kz - 1), kzHi = Math.min(nZ - 1, kz + 1);
            for (let ia = 0; ia < N_ANG; ia++) {
              const iL = (ia - 1 + N_ANG) % N_ANG, iR = (ia + 1) % N_ANG;
              const ring = 0.25 * prev[kz * N_ANG + iL] + 0.5 * prev[kz * N_ANG + ia] + 0.25 * prev[kz * N_ANG + iR];
              env[kz * N_ANG + ia] = Math.max(peak[kz * N_ANG + ia], 0.25 * prev[kzLo * N_ANG + ia] + 0.5 * ring + 0.25 * prev[kzHi * N_ANG + ia]);
            }
          }
        }
      }
      for (const p of points) {
        if (p[2] > zMax) continue;
        const zClamped = Math.min(zMax, Math.max(zMin, p[2]));
        const fz = (zClamped - zMin) / DZ, kz = Math.min(nZ - 2, Math.max(0, Math.floor(fz))), tz = fz - kz;
        const dx = p[0], dy = p[1] - cyHip, r = Math.hypot(dx, dy) || 1e-6;
        const th = Math.atan2(dy, dx), fi = ((th < 0 ? th + 2 * Math.PI : th) / (2 * Math.PI)) * N_ANG;
        const i0 = Math.floor(fi) % N_ANG, i1 = (i0 + 1) % N_ANG, ta = fi - Math.floor(fi);
        const r0 = env[kz * N_ANG + i0] * (1 - ta) + env[kz * N_ANG + i1] * ta;
        const r1 = env[(kz + 1) * N_ANG + i0] * (1 - ta) + env[(kz + 1) * N_ANG + i1] * ta;
        const rMin = r0 * (1 - tz) + r1 * tz;
        if (r < rMin) {
          const blend = p[2] > L.hipZ - 0.04 ? Math.min(1, Math.max(0, (zMax - p[2]) / 0.06)) : 1;
          const rNew = r + (rMin - r) * blend;
          p[0] = (dx / r) * rNew;
          p[1] = cyHip + (dy / r) * rNew;
          offSurfacePts.add(p);
        }
      }
    }
  }
  // Floor pooling: lay any part of the shell below FLOOR onto z = FLOOR,
  // starting from an isotropic meridional-arc radial projection and then
  // relaxing pooled vertices in XY against their exact 3D `cut` edge rest
  // lengths (with vertices above FLOOR pinned). Radial push alone stretches
  // circumferential edges by (r + push) / r (up to +75% on a long train),
  // which snaps back violently at t = 0 and crumples the pooled cloth;
  // Jacobi XY relaxation is direction-agnostic, X-symmetric, and draws free
  // train/hem edges smoothly to their true physical width at near-zero strain.
  if (points.some((p) => p[2] < FLOOR)) {
    const cy = centreY(L.hipZ), N_BIN = 72;
    const sumR = new Float64Array(N_BIN), cntR = new Int32Array(N_BIN);
    for (const p of points) {
      if (Math.abs(p[2] - FLOOR) > 0.06) continue;
      const dx = p[0], dy = p[1] - cy, r = Math.hypot(dx, dy);
      if (r < 1e-4) continue;
      const th = Math.atan2(dy, dx), b = Math.floor((((th < 0 ? th + 2 * Math.PI : th) / (2 * Math.PI)) * N_BIN)) % N_BIN;
      sumR[b] += r; cntR[b]++;
    }
    const rFloor = new Float64Array(N_BIN);
    for (let b = 0; b < N_BIN; b++) {
      if (cntR[b] > 0) { rFloor[b] = sumR[b] / cntR[b]; continue; }
      for (let off = 1; off <= N_BIN / 2; off++) {
        const b1 = (b + off) % N_BIN, b2 = (b - off + N_BIN) % N_BIN;
        if (cntR[b1] > 0 && cntR[b2] > 0) { rFloor[b] = 0.5 * (sumR[b1] / cntR[b1] + sumR[b2] / cntR[b2]); break; }
        if (cntR[b1] > 0) { rFloor[b] = sumR[b1] / cntR[b1]; break; }
        if (cntR[b2] > 0) { rFloor[b] = sumR[b2] / cntR[b2]; break; }
      }
    }
    const nPts = points.length;
    const pooled = new Uint8Array(nPts);
    const onMid = new Uint8Array(nPts);
    for (let i = 0; i < nPts; i++) {
      const p = points[i];
      if (p[2] >= FLOOR) continue;
      pooled[i] = 1;
      if (sameSides && Math.abs(p[0]) < 1e-6) onMid[i] = 1;
      const dx = p[0], dy = p[1] - cy, l = Math.hypot(dx, dy) || 1;
      const th = Math.atan2(dy, dx), fb = (((th < 0 ? th + 2 * Math.PI : th) / (2 * Math.PI)) * N_BIN);
      const b0 = Math.floor(fb) % N_BIN, b1 = (b0 + 1) % N_BIN, tf = fb - Math.floor(fb);
      const r0 = rFloor[b0] * (1 - tf) + rFloor[b1] * tf;
      const dr = Math.max(0, l - r0), drop = FLOOR - p[2];
      const push = Math.hypot(dr, drop) - dr;
      p[0] += (dx / l) * push; p[1] += (dy / l) * push; p[2] = FLOOR;
      if (onMid[i]) p[0] = 0;
      offSurfacePts.add(p);
    }
    // Collect unique edges touching at least one pooled vertex, with exact cut rest lengths.
    const seenE = new Set<number>();
    const eA: number[] = [], eB: number[] = [], eRest: number[] = [];
    const deg = new Float64Array(nPts);
    for (let t = 0; t < tris.length; t += 3) {
      for (let k = 0; k < 3; k++) {
        let a = tris[t + k], b = tris[t + ((k + 1) % 3)];
        if (!pooled[a] && !pooled[b]) continue;
        if (a > b) { const tmp = a; a = b; b = tmp; }
        const key = a * nPts + b;
        if (seenE.has(key)) continue;
        seenE.add(key);
        const ca = cut[a], cb = cut[b];
        const rest = Math.hypot(ca[0] - cb[0], ca[1] - cb[1], ca[2] - cb[2]);
        if (rest < 1e-7) continue;
        eA.push(a); eB.push(b); eRest.push(rest);
        if (pooled[a]) deg[a]++;
        if (pooled[b]) deg[b]++;
      }
    }
    if (eA.length > 0) {
      // Damped alternating forward/backward Gauss-Seidel XY edge-length projection:
      // smooth, flip-free, direction-agnostic, and strictly X-symmetric (when
      // sameSides is true, only the x <= 0 half is relaxed and mirrored afterward).
      const ITERS = 400, OMEGA = 0.35;
      for (let it = 0; it < ITERS; it++) {
        let maxMove = 0;
        const fwd = (it & 1) === 0;
        for (let k = 0; k < eA.length; k++) {
          const e = fwd ? k : eA.length - 1 - k;
          const a = eA[e], b = eB[e], pa = points[a], pb = points[b];
          const vx = pb[0] - pa[0], vy = pb[1] - pa[1], vz = pb[2] - pa[2];
          const d = Math.hypot(vx, vy, vz);
          if (d < 1e-9) continue;
          const s = (OMEGA * (d - eRest[e])) / d;
          const wa = pooled[a], wb = pooled[b], wsum = wa + wb;
          const cx = (vx * s) / wsum, cyE = (vy * s) / wsum;
          if (wa) {
            const mx = onMid[a] ? 0 : cx;
            pa[0] += mx; pa[1] += cyE;
            const m = Math.hypot(mx, cyE);
            if (m > maxMove) maxMove = m;
          }
          if (wb) {
            const mx = onMid[b] ? 0 : -cx;
            pb[0] += mx; pb[1] -= cyE;
            const m = Math.hypot(mx, cyE);
            if (m > maxMove) maxMove = m;
          }
        }
        if (maxMove < 1e-5) break;
      }
    }
  }
  const shell: GarmentShell = compact({ points, cut, tris, seams, panels, edges, ...(marks.length ? { marks } : {}) });
  // Each insert's slit ends where it was cut, let down as the cloth there was.
  const letDown = (p: number[]) => [p[0], p[1], p[2] - sinkAt(p)];
  if (inserts.length) shell.inserts = inserts.map((pi) => ({ ...pi, ends: pi.ends.map(letDown) as [number[], number[]], patch: pi.patch.map((q) => ({ ...q, p: letDown(q.p) })) }));
  if (shellWarnings.length) shell.warnings = shellWarnings;
  // Round the form under each point, where it is cut from: what an ease of
  // circumference is measured against.
  const perimeter = (radii: number[]) => radii.reduce((acc, r, i) => {
    const r2 = radii[(i + 1) % radii.length], a = (2 * Math.PI) / radii.length;
    return acc + Math.sqrt(r * r + r2 * r2 - 2 * r * r2 * Math.cos(a));
  }, 0);
  // Measured where it was cut, against the form there.
  const liftedOf = new Map<number[], number[]>();
  points.forEach((p, i) => liftedOf.set(p, lifted[i]));
  const asCut = shell.points.map((p) => liftedOf.get(p) ?? p);
  shell.part = asCut.map((p) => nearest(p));
  shell.hang = shell.points.map((p) => letDownBy.get(p) ?? 0);
  if (easeOf.size) {
    const C = shell.cut ?? shell.points;
    const nReach = Math.max(...[...easeOf.values()].map((e) => e.reach.length));
    shell.lengthen = {
      reach: Array.from({ length: nReach }, (_, k) => shell.points.map((p, i) => easeOf.get(p)?.reach[k] ?? C[i])),
      dir: shell.points.map((p) => easeOf.get(p)?.dir ?? [0, 0, 1]),
      seam: capEase(fab),
    };
    // Along the seams the pieces either side are cut alike on (a two-piece
    // sleeve's): how much longer the seam's own line is bent to the room, the
    // most of any bend, smoothed along it as a piece's lengthening is; both
    // pieces are laid to it there (laid each its own way, the two edges came
    // out up to 30% apart over the elbow, and worn the shorter was stretched).
    const alike = new Set(plan.seams.flatMap((sm) => (sm.kind === 'alongLimb' && sm.matched ? [sm.name] : [])));
    if (alike.size) {
      const L = shell.lengthen, sum = new Float64Array(shell.points.length), wt = new Float64Array(shell.points.length);
      const len = (q: number[], r: number[]) => Math.hypot(q[0] - r[0], q[1] - r[1], q[2] - r[2]);
      const runs = shell.seams.filter((sm) => alike.has(sm.name));
      for (const sm of runs) for (let k = 1; k < sm.path.length; k++) {
        const a = sm.path[k - 1], b = sm.path[k], l = len(C[a], C[b]);
        if (!(l > 1e-9)) continue;
        const by = Math.max(0, ...L.reach.map((set) => len(set[a], set[b]) / l - 1));
        for (const i of [a, b]) { sum[i] += by * l; wt[i] += l; }
      }
      const raw = shell.points.map((_, i) => (wt[i] > 0 ? sum[i] / wt[i] : NaN));
      // Smoothed over the points of the same seam within SMOOTH of each.
      const SMOOTH = 0.02, byName = new Map<string, Set<number>>();
      for (const sm of runs) { const set = byName.get(sm.name) ?? byName.set(sm.name, new Set()).get(sm.name)!; for (const i of sm.path) set.add(i); }
      const matched = raw.slice();
      for (const set of byName.values()) {
        const pts = [...set];
        for (const i of pts) {
          let acc = 0, w = 0;
          for (const j of pts) { const d = len(C[i], C[j]); if (d < SMOOTH) { const ww = 1 - d / SMOOTH; acc += raw[j] * ww; w += ww; } }
          if (w > 0) matched[i] = acc / w;
        }
      }
      L.matched = matched;
    }
  }
  shell.girth = asCut.map((p, i) => {
    const part = shell.part![i] as Part, limb = limbOf(part);
    if (!limb) return perimeter(bodyFormSection(form, Math.min(L.hpsZ, p[2])).radii);
    const sec = limb.section(Math.min(limb.length, Math.max(0, alongLimb(part, p))));
    return Math.PI * (3 * (sec.w + sec.h) - Math.sqrt((3 * sec.w + sec.h) * (sec.w + 3 * sec.h)));
  });
  // Subdivide triangles straddling a bent joint's inner miter crease where a short
  // 3D posed edge spans a much longer unbent `cut` rest length (e.g. 60 mm in `cut`
  // vs 15 mm in 3D at an 80° elbow), so the compressed crook cloth has hinged ~20 mm
  // triangles that fold smoothly instead of buckling as one rigid 6 cm plank.
  if (shell.cut) {
    const maxCutEdge = 0.95 * hMax;
    for (let pass = 0; pass < 4; pass++) {
      const C = shell.cut, P = shell.points, T = shell.tris;
      const split = new Map<string, number>();
      const eKey = (a: number, b: number) => (a < b ? `${a},${b}` : `${b},${a}`);
      const addMid = (a: number, b: number): number => {
        const k = eKey(a, b);
        const got = split.get(k);
        if (got !== undefined) return got;
        const id = P.length;
        split.set(k, id);
        P.push([(P[a][0] + P[b][0]) * 0.5, (P[a][1] + P[b][1]) * 0.5, (P[a][2] + P[b][2]) * 0.5]);
        C.push([(C[a][0] + C[b][0]) * 0.5, (C[a][1] + C[b][1]) * 0.5, (C[a][2] + C[b][2]) * 0.5]);
        if (shell.part) shell.part.push(shell.part[a]);
        if (shell.hang) shell.hang.push((shell.hang[a] + shell.hang[b]) * 0.5);
        if (shell.girth) shell.girth.push((shell.girth[a] + shell.girth[b]) * 0.5);
        if (shell.lengthen) {
          const L = shell.lengthen;
          for (let ri = 0; ri < L.reach.length; ri++) {
            const ra = L.reach[ri][a], rb = L.reach[ri][b];
            L.reach[ri].push([(ra[0] + rb[0]) * 0.5, (ra[1] + rb[1]) * 0.5, (ra[2] + rb[2]) * 0.5]);
          }
          const da = L.dir[a], db = L.dir[b];
          const dx = da[0] + db[0], dy = da[1] + db[1], dz = da[2] + db[2], dl = Math.hypot(dx, dy, dz) || 1;
          L.dir.push([dx / dl, dy / dl, dz / dl]);
          if (L.matched) {
            const ma = L.matched[a], mb = L.matched[b];
            L.matched.push(Number.isNaN(ma) || Number.isNaN(mb) ? NaN : (ma + mb) * 0.5);
          }
        }
        return id;
      };
      for (let t = 0; t < T.length; t += 3) {
        for (let e = 0; e < 3; e++) {
          const a = T[t + e], b = T[t + ((e + 1) % 3)];
          const lc = Math.hypot(C[a][0] - C[b][0], C[a][1] - C[b][1], C[a][2] - C[b][2]);
          if (lc <= maxCutEdge) continue;
          const lp = Math.hypot(P[a][0] - P[b][0], P[a][1] - P[b][1], P[a][2] - P[b][2]);
          if (lc > 1.25 * lp) addMid(a, b);
        }
      }
      if (!split.size) break;
      const nextTris: number[] = [];
      const triMap: number[][] = new Array(T.length / 3);
      const pushTri = (out: number[], i0: number, i1: number, i2: number) => {
        out.push(nextTris.length / 3);
        nextTris.push(i0, i1, i2);
      };
      for (let ti = 0; ti < T.length / 3; ti++) {
        const v0 = T[3 * ti], v1 = T[3 * ti + 1], v2 = T[3 * ti + 2];
        const m01 = split.get(eKey(v0, v1)), m12 = split.get(eKey(v1, v2)), m20 = split.get(eKey(v2, v0));
        const cnt = (m01 !== undefined ? 1 : 0) + (m12 !== undefined ? 1 : 0) + (m20 !== undefined ? 1 : 0);
        const out: number[] = [];
        if (cnt === 0) {
          pushTri(out, v0, v1, v2);
        } else if (cnt === 3) {
          pushTri(out, v0, m01!, m20!);
          pushTri(out, m01!, v1, m12!);
          pushTri(out, m20!, m12!, v2);
          pushTri(out, m01!, m12!, m20!);
        } else if (cnt === 1) {
          const [a, b, c, m] = m01 !== undefined ? [v0, v1, v2, m01] : m12 !== undefined ? [v1, v2, v0, m12] : [v2, v0, v1, m20!];
          pushTri(out, a, m, c);
          pushTri(out, m, b, c);
        } else {
          const [a, b, c, m1, m2] = m20 === undefined ? [v0, v1, v2, m01!, m12!] : m01 === undefined ? [v1, v2, v0, m12!, m20] : [v2, v0, v1, m20, m01];
          pushTri(out, m1, b, m2);
          const d1 = Math.hypot(C[m1][0] - C[c][0], C[m1][1] - C[c][1], C[m1][2] - C[c][2]);
          const d2 = Math.hypot(C[m2][0] - C[a][0], C[m2][1] - C[a][1], C[m2][2] - C[a][2]);
          if (d1 <= d2) {
            pushTri(out, a, m1, c);
            pushTri(out, m1, m2, c);
          } else {
            pushTri(out, a, m1, m2);
            pushTri(out, a, m2, c);
          }
        }
        triMap[ti] = out;
      }
      shell.tris = nextTris;
      for (const pn of shell.panels) pn.tris = pn.tris.flatMap((ti) => triMap[ti]);
      shell.seams = carryThrough(shell.seams, split);
      shell.edges = carryThrough(shell.edges, split);
      if (shell.marks) shell.marks = carryThrough(shell.marks, split);
    }

    // Seed gentle outward accordion pleats on heavily compressed bent-limb crooks so excess
    // sleeve fabric folds smoothly outward in parallel creases instead of chaotic Euler buckling.
    const P = shell.points, C = shell.cut, T = shell.tris, nV = P.length;
    const lockedBoundary = new Uint8Array(nV);
    for (const e of shell.edges) { lockedBoundary[e.path[0]] = 1; lockedBoundary[e.path[1]] = 1; }
    for (const s of shell.seams) {
      if (s.name.startsWith('armhole')) { lockedBoundary[s.path[0]] = 1; lockedBoundary[s.path[1]] = 1; }
    }
    const nxArr = new Float64Array(nV), nyArr = new Float64Array(nV), nzArr = new Float64Array(nV);
    const maxExcess = new Float64Array(nV);
    for (let t = 0; t < T.length; t += 3) {
      const i0 = T[t], i1 = T[t + 1], i2 = T[t + 2];
      const ux = P[i1][0] - P[i0][0], uy = P[i1][1] - P[i0][1], uz = P[i1][2] - P[i0][2];
      const vx = P[i2][0] - P[i0][0], vy = P[i2][1] - P[i0][1], vz = P[i2][2] - P[i0][2];
      const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      nxArr[i0] += nx; nyArr[i0] += ny; nzArr[i0] += nz;
      nxArr[i1] += nx; nyArr[i1] += ny; nzArr[i1] += nz;
      nxArr[i2] += nx; nyArr[i2] += ny; nzArr[i2] += nz;
      for (let e = 0; e < 3; e++) {
        const a = T[t + e], b = T[t + ((e + 1) % 3)];
        const lp = Math.hypot(P[a][0] - P[b][0], P[a][1] - P[b][1], P[a][2] - P[b][2]);
        const lc = Math.hypot(C[a][0] - C[b][0], C[a][1] - C[b][1], C[a][2] - C[b][2]);
        if (lp > 1e-4 && lc > 1.25 * lp) {
          const ex = lc - lp;
          if (ex > maxExcess[a]) maxExcess[a] = ex;
          if (ex > maxExcess[b]) maxExcess[b] = ex;
        }
      }
    }
    // Smooth excess field over 2 rings so the arch tapers smoothly into the surrounding sleeve.
    let exField = maxExcess;
    for (let pass = 0; pass < 2; pass++) {
      const next = Float64Array.from(exField);
      const cnt = new Uint16Array(nV);
      const sum = new Float64Array(nV);
      for (let t = 0; t < T.length; t += 3) {
        const i0 = T[t], i1 = T[t + 1], i2 = T[t + 2];
        sum[i0] += exField[i1] + exField[i2]; cnt[i0] += 2;
        sum[i1] += exField[i0] + exField[i2]; cnt[i1] += 2;
        sum[i2] += exField[i0] + exField[i1]; cnt[i2] += 2;
      }
      for (let i = 0; i < nV; i++) if (cnt[i] > 0) next[i] = 0.5 * exField[i] + 0.5 * (sum[i] / cnt[i]);
      exField = next;
    }
    const WAVE_M = 0.036;
    for (let i = 0; i < nV; i++) {
      if (lockedBoundary[i] || exField[i] <= 0.0015) continue;
      const part = shell.part?.[i] as Part | undefined;
      const limb = part ? limbOf(part) : null;
      if (!limb) continue;
      const nl = Math.hypot(nxArr[i], nyArr[i], nzArr[i]);
      if (nl < 1e-12) continue;
      const drafted = draftedLimbs.get(part!)?.straight ?? limb.path;
      const sCut = drafted.closest(C[i], limb.length + 0.2).s;
      const amp = Math.min(0.014, exField[i] * 0.9);
      const lift = amp * (0.55 + 0.45 * Math.cos((2 * Math.PI * (sCut - limb.path.jointAt)) / WAVE_M));
      P[i][0] += (nxArr[i] / nl) * lift;
      P[i][1] += (nyArr[i] / nl) * lift;
      P[i][2] += (nzArr[i] / nl) * lift;
      offSurfacePts.add(P[i]);
    }
  }
  // Clear any residual self-crossings on the shell (e.g. from let-down or
  // insert-slit lips at a concave underarm crease) before mirroring so both
  // sides stay identical and downstream inserts/lining start on a clean host.
  uncrossTo(shell.points, shell.tris, shell.points);
  // The same either side, cut the same either side: its left half and that half's mirror image.
  const mirrored = sameSides ? mirrorShell(shell) : null;
  if (mirrored && !mirrored.shell.mirror && mirrored.report.kept) mirrorSkipReason = `mirrorShell: ${mirrored.report.kept}`;
  const outShell = mirrored ? mirrored.shell : shell;
  if (options.checkInvariants) {
    // Evaluate exact surface residual on non-pooled, non-posed-cleared final points,
    // and exact line function residual on lifted coordinates of every seam and edge vertex.
    const surface = evaluateSurfaceInvariant(
      outShell.points,
      (p) => fieldPoint(p[0], p[1], p[2]),
      { exclude: (p) => offSurfacePts.has(p) || p[2] <= FLOOR + 1e-6 },
    );
    const outLifted = outShell.points.map((p, i) => [p[0], p[1], p[2] + (outShell.hang?.[i] ?? 0)]);
    const lineReport = evaluateLineInvariant(
      outLifted,
      [...outShell.seams, ...outShell.edges],
      lineFns,
      lineExact,
      { exclude: (i) => offSurfacePts.has(outShell.points[i]) || outShell.points[i][2] <= FLOOR + 1e-6 },
    );
    if (stages) {
      stages.push({
        stage: 'final',
        points: outShell.points.length,
        tris: Math.floor(outShell.tris.length / 3),
        crossings: 0,
        surfaceMaxResidual: surface.maxResidual,
        surfaceP95Residual: surface.p95Residual,
        lineMaxResidual: lineReport.maxResidual,
        lineP95Residual: lineReport.p95Residual,
      });
    }
    outShell.invariants = verifyShellInvariants(outShell, { surface, lines: lineReport, stages: stages ?? undefined, mirrorSkipReason });
    if (stages?.length) stages[stages.length - 1].crossings = outShell.invariants.crossings.count;
  }
  return outShell;
}

/** Runs of two points, each split in two through the point let into its edge, if one was. */
function carryThrough<T extends { path: number[] }>(list: T[], split: Map<string, number>): T[] {
  return list.flatMap((sm) => {
    const [a, b] = sm.path, c = split.get(a < b ? `${a},${b}` : `${b},${a}`);
    return c === undefined ? [sm] : [{ ...sm, path: [a, c] }, { ...sm, path: [c, b] }];
  });
}

/**
 * A web: a sheet from the underside of a limb, `along` it from its root, to
 * the body's side (`sideAt`: the side point at a height) `depth` down from
 * the root, closed with a little thickness so it has an inside. Under a
 * batwing sleeve, the cloth stands off it as off any part.
 */
function webSheet(limb: FormLimb, along: number, depth: number, sideAt: (z: number) => number[]): { points: number[][]; tris: number[] } {
  const n = Math.max(4, Math.ceil(along / 0.025)), zTop = limb.path.at(0)[2], z0 = zTop - limb.section(0).h, z1 = Math.min(z0 - 0.02, zTop - depth);
  const rootX = limb.path.at(0)[0], sideSign = Math.sign(rootX) || 1;
  const clampMedial = (pt: number[]) => {
    const out = pt.slice();
    // Keep torso-side points strictly medial to the arm root so upper-chest
    // deltoid overhang never folds the web back over the arm underside.
    if (sideSign * out[0] > sideSign * rootX - 0.005) out[0] = rootX - sideSign * 0.005;
    return out;
  };
  const a: number[][] = [];
  for (let i = 0; i <= n; i++) {
    const s = (along * i) / n, sec = limb.section(s);
    a.push([sec.c[0], sec.c[1], sec.c[2] - sec.h]);
  }
  // Smooth concave batwing curve from the torso side at depth (p0) sweeping
  // tangentially into the underside of the arm at s = along with C1 continuity
  // (dw/dt = 0 at t = 1) and b[i][2] strictly below a[i][2] so the web never
  // self-intersects or ends in a vertical cliff at the elbow.
  const p0 = clampMedial(sideAt(z1));
  const b: number[][] = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n, w = Math.pow(1 - t, 1.5);
    b.push([
      a[i][0] + w * (p0[0] - a[i][0]),
      a[i][1] + w * (p0[1] - a[i][1]),
      Math.min(a[i][2] - 0.002, a[i][2] + w * (p0[2] - a[i][2])),
    ]);
  }
  // Strictly X-symmetric outward normal perpendicular to the arm tangent and -Z
  // (avoids sign-flip when depth is small and across is nearly anti-parallel to along3).
  const cross = (u: number[], v: number[]) => [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
  const unit = (v: number[]) => { const l = Math.hypot(v[0], v[1], v[2]); return l > 1e-9 ? v.map((x) => x / l) : null; };
  const normals: number[][] = [];
  for (let i = 0; i <= n; i++) {
    const j = Math.min(n - 1, i), along3 = a[j + 1].map((v, k) => v - a[j][k]);
    const nm = unit(cross([0, 0, -1], along3)) ?? normals[normals.length - 1] ?? [0, sideSign, 0];
    normals.push(nm);
  }
  const points: number[][] = [];
  for (let i = 0; i <= n; i++) {
    const thk = 0.01 * (1 - 0.8 * (i / n));
    for (const q of [a[i], b[i]]) for (const sgn of [1, -1]) points.push(q.map((v, k) => v + sgn * thk * normals[i][k]));
  }
  // Point (i, side 0 = limb / 1 = body, face 0 = +normal / 1 = -normal).
  const id = (i: number, side: number, face: number) => i * 4 + side * 2 + face;
  const tris: number[] = [];
  const quad = (p: number, q: number, r: number, t: number) => tris.push(p, q, r, p, r, t);
  for (let i = 0; i < n; i++) {
    quad(id(i, 0, 0), id(i, 1, 0), id(i + 1, 1, 0), id(i + 1, 0, 0));
    quad(id(i, 0, 1), id(i + 1, 0, 1), id(i + 1, 1, 1), id(i, 1, 1));
    quad(id(i, 0, 0), id(i + 1, 0, 0), id(i + 1, 0, 1), id(i, 0, 1));
    quad(id(i, 1, 0), id(i, 1, 1), id(i + 1, 1, 1), id(i + 1, 1, 0));
  }
  quad(id(0, 0, 0), id(0, 0, 1), id(0, 1, 1), id(0, 1, 0));
  quad(id(n, 0, 0), id(n, 1, 0), id(n, 1, 1), id(n, 0, 1));
  return { points, tris };
}

/** The triangles of the connected pieces that make up most of the surface (no specks). */
function largestPieces(nPoints: number, tris: number[]): number[] {
  const parent = Array.from({ length: nPoints }, (_, i) => i);
  const find = (i: number): number => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  for (let t = 0; t < tris.length; t += 3) { const a = find(tris[t]); parent[find(tris[t + 1])] = a; parent[find(tris[t + 2])] = a; }
  const size = new Map<number, number>();
  for (let t = 0; t < tris.length; t += 3) { const r = find(tris[t]); size.set(r, (size.get(r) ?? 0) + 1); }
  const biggest = Math.max(0, ...size.values());
  const out: number[] = [];
  for (let t = 0; t < tris.length; t += 3) if ((size.get(find(tris[t])) ?? 0) >= 0.05 * biggest) out.push(tris[t], tris[t + 1], tris[t + 2]);
  return out;
}

/**
 * A point moved the least way onto where every component of `F` is zero (up
 * to three: a surface, and a line or two across it), by Gauss-Newton with
 * central differences `e` wide; it moves no further than `most` in all (a
 * line's function read far off it is not to be trusted), and not at all if
 * the functions do not meet near it; no step longer than `most`, none that
 * brings it no nearer, and never read further than twice that from where it began.
 */
export function projectOnto(p: number[], F: (q: number[]) => number[], e: number, most: number): void {
  const p0x = p[0], p0y = p[1], p0z = p[2], invE = 1 / e, maxDist = 2 * most;
  const probe = [0, 0, 0];
  let r = F(p);
  for (let it = 0; it < 12; it++) {
    const m = r.length;
    // Ten micrometres is on it: a line read off a rounded table (a neckline's centre) never reads nearer.
    let done = true;
    for (let j = 0; j < m; j++) if (Math.abs(r[j]) >= 1e-5) { done = false; break; }
    if (done) break;
    // Forward differences: half the readings of central ones, as near at a quarter of a cell.
    const J: number[][] = new Array(m);
    for (let j = 0; j < m; j++) J[j] = [0, 0, 0];
    const bx = p[0], by = p[1], bz = p[2];
    probe[0] = bx + e; probe[1] = by; probe[2] = bz;
    let fa = F(probe);
    for (let j = 0; j < m; j++) J[j][0] = (fa[j] - r[j]) * invE;
    probe[0] = bx; probe[1] = by + e; probe[2] = bz;
    fa = F(probe);
    for (let j = 0; j < m; j++) J[j][1] = (fa[j] - r[j]) * invE;
    probe[0] = bx; probe[1] = by; probe[2] = bz + e;
    fa = F(probe);
    for (let j = 0; j < m; j++) J[j][2] = (fa[j] - r[j]) * invE;
    let dx = 0, dy = 0, dz = 0;
    if (m === 1) {
      const j0 = J[0], a00 = j0[0] * j0[0] + j0[1] * j0[1] + j0[2] * j0[2];
      if (Math.abs(a00) < 1e-14) break;
      const y0 = r[0] / a00;
      dx = j0[0] * y0; dy = j0[1] * y0; dz = j0[2] * y0;
    } else if (m === 2) {
      const j0 = J[0], j1 = J[1];
      const a00 = j0[0] * j0[0] + j0[1] * j0[1] + j0[2] * j0[2];
      const a01 = j0[0] * j1[0] + j0[1] * j1[1] + j0[2] * j1[2];
      const a11 = j1[0] * j1[0] + j1[1] * j1[1] + j1[2] * j1[2];
      const piv = Math.abs(a00) >= Math.abs(a01) ? a00 : a01;
      const det = a00 * a11 - a01 * a01;
      if (Math.abs(piv) < 1e-14 || Math.abs(det / piv) < 1e-14) break;
      const invDet = 1 / det;
      const y0 = (a11 * r[0] - a01 * r[1]) * invDet;
      const y1 = (a00 * r[1] - a01 * r[0]) * invDet;
      dx = j0[0] * y0 + j1[0] * y1; dy = j0[1] * y0 + j1[1] * y1; dz = j0[2] * y0 + j1[2] * y1;
    } else {
      const A: number[][] = new Array(m);
      for (let i = 0; i < m; i++) {
        const row = new Array(m), u = J[i];
        for (let j = 0; j < m; j++) { const v = J[j]; row[j] = u[0] * v[0] + u[1] * v[1] + u[2] * v[2]; }
        A[i] = row;
      }
      const y = solveSmall(A, r);
      if (!y) break;
      for (let j = 0; j < m; j++) { const yj = y[j]; dx += J[j][0] * yj; dy += J[j][1] * yj; dz += J[j][2] * yj; }
    }
    // No step longer than the point may move in all (a trust region): where
    // two lines are all but parallel (a quilting ring beside a cuff) the step
    // off their near-singular crossing went metres, and a curve's nearest
    // segment, asked from that far, searched shell after shell of empty cells:
    // the shell never finished building. And only a step that brings it
    // nearer, halved till one does: over a crease (the top of the gap between
    // two legs) a full step overshot, and the next came all the way back.
    const len = Math.hypot(dx, dy, dz);
    let scale = len > most ? most / len : 1, taken = false;
    let r0 = 0;
    for (let j = 0; j < m; j++) r0 += r[j] * r[j];
    for (let half = 0; half < 8; half++, scale *= 0.5) {
      const qx = bx - dx * scale, qy = by - dy * scale, qz = bz - dz * scale;
      if (!(Math.hypot(qx - p0x, qy - p0y, qz - p0z) <= maxDist)) continue;
      probe[0] = qx; probe[1] = qy; probe[2] = qz;
      const rq = F(probe);
      let rn = 0;
      for (let j = 0; j < m; j++) rn += rq[j] * rq[j];
      if (rn < r0) { p[0] = qx; p[1] = qy; p[2] = qz; r = rq; taken = true; break; }
    }
    if (!taken) break;
    if (len * scale < 1e-6) break;
  }
  const moved = Math.hypot(p[0] - p0x, p[1] - p0y, p[2] - p0z);
  if (!(moved <= most)) { p[0] = p0x; p[1] = p0y; p[2] = p0z; }
}

/** A small symmetric system solved by Gaussian elimination with pivoting; null if singular. */
function solveSmall(A: number[][], b: number[]): number[] | null {
  const n = b.length, M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c++) {
    let piv = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r;
    if (Math.abs(M[piv][c]) < 1e-14) return null;
    [M[c], M[piv]] = [M[piv], M[c]];
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r][c] / M[c][c];
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  return M.map((row, i) => row[n] / row[i]);
}

/** A line is the same either side when its image is at least this share of its length (one drawn one side only has none). */
const LINE_SAME = 0.5;

/** Under this, degrees, a triangle is thin enough to be made fairer (fairFlips, and its points evened out). */
const FAIR_ANGLE = 15;
/**
 * A line's run is divided only where its middle lies off the chord by less
 * than this share of it: past it, a tooth too sharp for the triangles (a
 * frayed hem's). A right-angled corner is 0.5: at 0.3 a trouser crotch's back
 * corner (0.54) was left cut across, its centre seam 2.3 mm short of the one
 * on a grid half the size (0.5 mm at 0.6). A tooth divided at 0.6 that
 * crosses the cloth is put back (uncrossTo); none did on the urban cutoffs.
 */
const SPIKE = 0.6;
/** A run of a line this short against the edges round its ends is merged into one point. */
const SHORT_RUN = 0.2;

/** The smallest angle of triangle `t` (index into tris), degrees. */
function minAngle(P: number[][], T: number[], t: number): number {
  const a = P[T[t]], b = P[T[t + 1]], c = P[T[t + 2]];
  const L = (u: number[], v: number[]) => Math.hypot(u[0] - v[0], u[1] - v[1], u[2] - v[2]);
  const la = L(b, c), lb = L(a, c), lc = L(a, b);
  const ang = (x: number, y: number, z: number) => (y * z > 0 ? Math.acos(Math.max(-1, Math.min(1, (y * y + z * z - x * x) / (2 * y * z)))) : 0);
  return (Math.min(ang(la, lb, lc), ang(lb, la, lc), ang(lc, la, lb)) * 180) / Math.PI;
}

/**
 * Edges flipped, in place, where the two triangles either side are fatter for
 * it (their smallest angle larger) and the surface does not fold: never an
 * edge in `locked` (a seam, an open edge), never to an edge that is already one.
 */
export function fairFlips(P: number[][], T: number[], locked: Set<string>, onLine?: Map<number, Set<string>>): number {
  // Nor to a triangle with its corners all on one line (on a line in a plane, it stands in that plane, across the surface).
  const allOnOne = (a: number, b: number, c: number) => { const A = onLine?.get(a), B = onLine?.get(b), C = onLine?.get(c); return !!A && !!B && !!C && [...A].some((n) => B.has(n) && C.has(n)); };
  const N = P.length, key = (a: number, b: number) => (a < b ? a * N + b : b * N + a), sKey = (a: number, b: number) => (a < b ? `${a},${b}` : `${b},${a}`);
  const normal = (a: number[], b: number[], c: number[]) => { const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]]; return [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]]; };
  const unit = (n: number[]) => { const l = Math.hypot(n[0], n[1], n[2]) || 1; return [n[0] / l, n[1] / l, n[2] / l]; };
  let flips = 0;
  for (let pass = 0; pass < 6; pass++) {
    const owners = new Map<number, number[]>();
    for (let t = 0; t < T.length; t += 3) for (let e = 0; e < 3; e++) { const k = key(T[t + e], T[t + ((e + 1) % 3)]); const l = owners.get(k); if (l) l.push(t); else owners.set(k, [t]); }
    let did = 0;
    const touched = new Set<number>(), made = new Set<number>();
    for (const [k, ts] of owners) {
      if (ts.length !== 2) continue;
      const [t1, t2] = ts;
      const ka = Math.floor(k / N), kb = k % N;
      if (locked.has(sKey(ka, kb))) continue;
      if (touched.has(t1) || touched.has(t2)) continue;
      // t1 runs a -> b, t2 b -> a.
      let e1 = -1;
      for (let e = 0; e < 3; e++) { const x = T[t1 + e], y = T[t1 + ((e + 1) % 3)]; if (key(x, y) === k) { e1 = e; break; } }
      const a = T[t1 + e1], b = T[t1 + ((e1 + 1) % 3)], c = T[t1 + ((e1 + 2) % 3)];
      let d = -1;
      for (let e = 0; e < 3; e++) { const x = T[t2 + e], y = T[t2 + ((e + 1) % 3)]; if (x === b && y === a) d = T[t2 + ((e + 2) % 3)]; }
      // Not to an edge there is already, nor one an earlier flip this pass made (two triangles on it turned the mesh non-manifold).
      if (d < 0 || c === d || owners.has(key(c, d)) || made.has(key(c, d))) continue;
      if (allOnOne(c, a, d) || allOnOne(c, d, b)) continue;
      const before = Math.min(minAngle(P, T, t1), minAngle(P, T, t2));
      if (before >= FAIR_ANGLE * 2) continue;
      const n1 = unit(normal(P[a], P[b], P[c])), n2 = unit(normal(P[b], P[a], P[d]));
      const m1 = unit(normal(P[c], P[a], P[d])), m2 = unit(normal(P[c], P[d], P[b]));
      // The two new ones face as the old ones did, and not folded on each other.
      const navg = unit([n1[0] + n2[0], n1[1] + n2[1], n1[2] + n2[2]]);
      if (m1[0] * navg[0] + m1[1] * navg[1] + m1[2] * navg[2] < 0.5 || m2[0] * navg[0] + m2[1] * navg[1] + m2[2] * navg[2] < 0.5) continue;
      if (m1[0] * m2[0] + m1[1] * m2[1] + m1[2] * m2[2] < 0.5) continue;
      const old1 = [T[t1], T[t1 + 1], T[t1 + 2]], old2 = [T[t2], T[t2 + 1], T[t2 + 2]];
      T[t1] = c; T[t1 + 1] = a; T[t1 + 2] = d;
      T[t2] = c; T[t2 + 1] = d; T[t2 + 2] = b;
      if (Math.min(minAngle(P, T, t1), minAngle(P, T, t2)) <= before + 1e-9) { T.splice(t1, 3, ...old1); T.splice(t2, 3, ...old2); continue; }
      touched.add(t1); touched.add(t2);
      made.add(key(c, d));
      did++;
    }
    flips += did;
    if (!did) break;
  }
  return flips;
}

/**
 * Nothing put through the cloth: where what was moved since `safe` (each
 * point's place then) leaves the surface crossing itself, the points of each
 * crossing put back there, until none is left. Each stage of the shell's
 * settling puts back to where the stage before left it, uncrossed: put back
 * to where the cuts left them, a crotch the cuts crossed was crossed again.
 */
function uncrossTo(points: number[][], tris: number[], safe: number[][], keep?: Set<number>): number {
  const mesh = untangleMesh(points.length, Int32Array.from(tris), new Int32Array(0));
  let triedKeepRevert = false;
  for (let round = 0; round < 32; round++) {
    const crossed = findCrossings(Float64Array.from(points.flat()), mesh);
    if (!crossed.length) return 0;
    let back = 0;
    const revert = (allowKeep: boolean) => {
      for (const c of crossed) for (const q of [c.a, c.b, tris[3 * c.t], tris[3 * c.t + 1], tris[3 * c.t + 2]]) {
        if (!allowKeep && keep?.has(q)) continue;
        const o = safe[q], p = points[q];
        if (o && (p[0] !== o[0] || p[1] !== o[1] || p[2] !== o[2])) { p[0] = o[0]; p[1] = o[1]; p[2] = o[2]; back++; }
      }
    };
    if (keep?.size) revert(false);
    else revert(true);
    if (!back) {
      // Crossings involving only settled line vertices (or already present in
      // `safe`): untangle locally first before snapping settled line vertices
      // back to `safe` (e.g. a coarse armpit chord 10 mm off the crease).
      const n = points.length, X = Float64Array.from(points.flat()), w = new Float64Array(n).fill(1);
      const dx = new Float64Array(3 * n), count = new Float64Array(n);
      const modes = [contourStep, regionStep, edgeStep];
      let cx = crossed, bestC = cx.length;
      const bestX = X.slice();
      for (let it = 0, mode = 0; it < 60 && cx.length && mode < modes.length; it++) {
        if (!modes[mode](X, w, mesh, cx, 0.001, dx, count)) { mode++; continue; }
        for (let k = 0; k < 3 * n; k++) X[k] += dx[k];
        cx = findCrossings(X, mesh);
        if (cx.length < bestC) { bestC = cx.length; bestX.set(X); }
      }
      // An open boundary lip (e.g. an insert slit on a concave crease) can form
      // an open crossing contour that contour/region steps skip: locally smooth
      // only the crossing vertices toward their mesh neighbours until clear.
      if (bestC > 0) {
        X.set(bestX);
        cx = findCrossings(X, mesh);
        const nbrs = new Map<number, number[]>();
        for (let t = 0; t < tris.length; t += 3) for (let e = 0; e < 3; e++) {
          const a = tris[t + e], b = tris[t + ((e + 1) % 3)];
          let la = nbrs.get(a); if (!la) nbrs.set(a, (la = [])); if (!la.includes(b)) la.push(b);
          let lb = nbrs.get(b); if (!lb) nbrs.set(b, (lb = [])); if (!lb.includes(a)) lb.push(a);
        }
        for (let step = 0; step < 40 && bestC > 0; step++) {
          const verts = new Set<number>();
          for (const c of cx) for (const q of [c.a, c.b, tris[3 * c.t], tris[3 * c.t + 1], tris[3 * c.t + 2]]) verts.add(q);
          const next = new Map<number, [number, number, number]>();
          for (const q of verts) {
            const ns = nbrs.get(q);
            if (!ns?.length) continue;
            let ax = 0, ay = 0, az = 0;
            for (const nb of ns) { ax += X[3 * nb]; ay += X[3 * nb + 1]; az += X[3 * nb + 2]; }
            const inv = 1 / ns.length;
            next.set(q, [X[3 * q] + 0.35 * (ax * inv - X[3 * q]), X[3 * q + 1] + 0.35 * (ay * inv - X[3 * q + 1]), X[3 * q + 2] + 0.35 * (az * inv - X[3 * q + 2])]);
          }
          for (const [q, p] of next) { X[3 * q] = p[0]; X[3 * q + 1] = p[1]; X[3 * q + 2] = p[2]; }
          cx = findCrossings(X, mesh);
          if (cx.length < bestC) { bestC = cx.length; bestX.set(X); }
        }
      }
      if (bestC === 0) {
        for (let i = 0; i < n; i++) { points[i][0] = bestX[3 * i]; points[i][1] = bestX[3 * i + 1]; points[i][2] = bestX[3 * i + 2]; }
        return 0;
      }
      if (keep?.size && !triedKeepRevert) {
        triedKeepRevert = true;
        revert(true);
        if (back) continue;
      }
      if (bestC < crossed.length) {
        for (let i = 0; i < n; i++) { points[i][0] = bestX[3 * i]; points[i][1] = bestX[3 * i + 1]; points[i][2] = bestX[3 * i + 2]; }
      }
      return bestC;
    }
  }
  return findCrossings(Float64Array.from(points.flat()), mesh).length;
}

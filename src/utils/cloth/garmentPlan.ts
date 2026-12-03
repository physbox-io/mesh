/**
 * What a garment is, as data the builder (garmentShell) reads: the parts of
 * the form it covers and how far off each it stands, the cuts that open it,
 * and the seams that cut it into panels. Every primitive here is generic (a
 * plane at a height, a ring round a limb, the boundary between two parts);
 * what makes a t-shirt a t-shirt and not a skirt is only which of them its
 * draft asks for. `garmentPlan` turns a draft into one; the kinds in
 * GARMENT_DEFAULTS are presets of the draft, nothing more.
 *
 * Z-up, metres, in the form's frame; +x the wearer's left, -y the front.
 */

import type { BodyFormMeasurements, ClothMaterial, EdgeProfile, GarmentDart, GarmentDraft, GarmentHeight, GarmentInsert, GarmentPlane, GarmentPlaneSeam } from '../../types/cloth';
import { mirrorSide, shellLines, type ResolvedGarmentCurve } from './garmentCurves';
import { resolveGarmentHeight, resolveGarmentHeightRange, resolveGarmentPoint } from './garmentPoint';
import { bodyFormSection, bodyLandmarks } from './bodyForm';
import { DRAFT_ELBOW, ELBOW_ROOM, defaultLimbGirths, formLimbs, type FormLimb, type LimbName } from './formLimbs';
import { garmentSettings, sleeveCut, sleevePieces } from './garments';
import { fabricMaterial } from './clothMesh';
import { bodiceDarts, dartLines, dartNear, formPlace, type DartLine } from './garmentDarts';
import { lapelCuts } from './garmentCollars';
import { edgeOf, profileAt } from './edgeProfile';
import { CAP_NEED, capEase } from './garmentFullness';
import { diamondOutline } from './garmentInserts';

type ResolvedPlane = Omit<GarmentPlane, 'point' | 'z'> & { point: number[]; z?: [number, number] };
type ResolvedPlaneSeam = Omit<GarmentPlaneSeam, 'point' | 'z'> & { point: number[]; z?: [number, number] };

/** A part of the form, or a web: a sheet strung between a limb's underside and the body's side, as a batwing is. */
export type Part = 'skin' | LimbName | 'webL' | 'webR';

/** A part the garment covers, and how far off it the cloth stands. */
export interface PartCover {
  part: Part;
  /** Stand-off from the part, metres. */
  off: number;
  /** Growing stand-off by height: nothing at z0, `add` at z1, and on past it (a flared skirt). */
  flare?: { z0: number; z1: number; add: number };
  /** Growing stand-off along a limb: nothing at s0, `add` at s1, and on past it (a flared or straight trouser leg). */
  flareAlong?: { s0: number; s1: number; add: number };
  /** A snug band: stand-off `off` at height z (and within radius `r` if given), easing to the cover's own over `over` metres. */
  snug?: { z: number; r?: number; off: number; over: number };
  /** Along a limb: `off` at the root easing to `end` at `len`. */
  taper?: { len: number; end: number };
  /** A web: from the limb's root `along` it, and `depth` down the body's side from the limb's root. */
  web?: { limb: LimbName; along: number; depth: number };
  /** The skin's mesh: hung straight below `hangFrom` (no shaping under the bust, tapering into the pelvis below `hangTo` when `legs` follow), carried down as the hips to `downTo` (a skirt). */
  skin?: { hangFrom?: number; hangTo?: number; downTo?: number };
  /** How its panels are named: front and back (and which side), a sleeve, or numbered gores. */
  names: 'frontBack' | 'frontBackSide' | 'sleeve' | 'gore';
}

/** Where the surface is cut open. Negative is cut away. `on`: only where the cloth is nearest one of these parts. */
export type GarmentCut =
  /** `shapeFront`/`shapeBack`: its drop across, as a fraction of the depth (GarmentEdge); unset, round. */
  | { kind: 'neckline'; half: number; front: number; back: number; shapeFront?: EdgeProfile; shapeBack?: EdgeProfile }
  /** Keep above z; lower at the centre back by `train`, tapering off to the sides; lower again by `profile` round the body. */
  | { kind: 'hem'; z: number; train: number; on: Part[]; profile?: EdgeProfile }
  /** Keep below z (higher by `profile` round the body). */
  | { kind: 'waist'; z: number; on: Part[]; profile?: EdgeProfile }
  /** Keep within `s` of a limb's root (a sleeve's end), or beyond it; further by `profile` round the limb. */
  | { kind: 'limbEnd'; limb: LimbName; s: number; on: Part[]; profile?: EdgeProfile }
  | { kind: 'limbStart'; limb: LimbName; s: number; on: Part[]; profile?: EdgeProfile }
  /** Round where a limb leaves the body, as deep as asked past its section. */
  | { kind: 'armhole'; limb: LimbName; extra: number }
  /** Away on the normal's side of a plane, within its mask. */
  | ({ kind: 'plane'; name?: string } & ResolvedPlane);

/** A seam: a generic line the surface is cut through, and where. */
export type GarmentSeam =
  /** The plane between front and back: side and shoulder seams, inside and outside leg. */
  | { kind: 'frontBack'; on: Part[] }
  /** The centre plane: a pair of trousers' front and back rise. */
  | { kind: 'centre' }
  /** The centre front cut open and left open (a jacket): its two edges are not sewn. */
  | { kind: 'frontOpening'; on: Part[] }
  /**
   * Where the cloth stops being nearer `a` and is nearer `b`, within `within`
   * of b's root (an armhole). `beyond`: the cloth on the normal's side of this
   * plane counts as b's too (a raglan's, its seam carried up to the neckline).
   */
  | { kind: 'partBoundary'; name: string; a: Part; b: LimbName; within: number; beyond?: { point: number[]; normal: number[] } }
  /**
   * A line along a limb, under it; `over` the top as well. With `angle`: the
   * half plane out from the limb's line that far round it from under it
   * toward the front, degrees (told at the root, where the pose has not turned
   * it): a two-piece sleeve's forearm and hind-arm seams. `matched`: the
   * pieces either side are cut alike along it, each laid as long there as the
   * seam's own line with any lengthening (an elbow's ease; garmentShell).
   */
  | { kind: 'alongLimb'; name: string; limb: LimbName; over: boolean; angle?: number; matched?: boolean }
  /** Lines evenly round a limb, along it. */
  /** `n` lines along a limb, evenly round its section at `at` along it (by length round it). */
  | { kind: 'roundLimb'; limb: LimbName; n: number; at?: number }
  /** A ring round a limb, `s` along it: a tube past a bent joint cut in two there, each half straight enough to lie flat. */
  | { kind: 'limbRing'; name: string; limb: LimbName; s: number }
  /**
   * A dart round a limb at `s` along it, from the seam under it round the
   * back to its point at the back (`toward`, square to the limb at its root:
   * the way the point lies, carried along with the limb, so it is cut in the
   * same place whatever the pose): an elbow's dart.
   */
  | { kind: 'limbDart'; name: string; limb: LimbName; s: number; toward: number[] }
  /** Along a plane, within its mask; `open`: cut and left open. */
  | ({ kind: 'plane' } & ResolvedPlaneSeam)
  /** A dart: a slit from its apex along a line on the garment (garmentDarts). */
  | ({ kind: 'dart' } & DartLine)
  /** A curve drawn on the garment (GarmentCurve), sewn or left open; drawn cuts are cut with the openings. */
  | { kind: 'curve'; line: ResolvedGarmentCurve };

export interface GarmentPlan {
  covers: PartCover[];
  cuts: GarmentCut[];
  seams: GarmentSeam[];
  /** The darts it gives itself (bust, sleeve cap, elbow), as the draft would list them: listed in `darts`, each is the draft's own and the plan's is left out. */
  autoDarts?: GarmentDart[];
  /** The inserts it gives itself (a woven cut-on sleeve's underarm gusset), as the draft would list them: one of the same name in `inserts` replaces it. */
  autoInserts?: GarmentInsert[];
}

/**
 * A two-piece sleeve's seams, degrees round the arm from under it toward the
 * front (at its root): the forearm seam through the crook, a third of the way
 * round from under the arm to the front, and the hind-arm seam down the back
 * of the elbow, so the under sleeve is the narrower (a third of the way
 * round). Each piece runs from where the elbow needs least (the crook) to
 * where it needs most (its point), so each lies flat cut longer at its
 * hind-arm edge, and the two are laid as long there as the seam's own line
 * (garmentShell, lengthen.matched). Worn on an 80 degree elbow, the sleeves'
 * strain p99 at 30 / -90: 8.3%; 60 / -90 9.5%, 75 / -90 9.6%, 45 / -90 12.6%,
 * 60 / -75 11.3%, 60 / -105 10.0% (a shawl-collared jacket, the seams not
 * yet laid alike); turned along the arm (0 or 15 at the root to 30, 10 to
 * 40), no better.
 */
export const FOREARM_SEAM = 30;
export const HIND_ARM_SEAM = -90;

/**
 * Set-in sleeves that run on over the elbow's room to bend (FormLimb.room):
 * how much longer their backs are cut there (garmentShell's elbow ease),
 * about, by arm: the outside of the further bend, at the sleeve's distance
 * off the line, over the stretch of line the bend takes.
 */
function elbowNeeds(draft: GarmentDraft, form: BodyFormMeasurements, layer = 0): Map<LimbName, number> {
  const d = garmentSettings(draft) as Required<GarmentDraft>, limbs = formLimbs(form), out = new Map<LimbName, number>();
  if (d.over || d.top !== 'neck') return out;
  const sleeveOff = standOff(Math.max(0.03, d.ease * 0.5), layer);
  for (const arm of ['armL', 'armR'] as const) {
    if (sleeveCut(draft, arm) === 'cutOn') continue;
    const len = arm === 'armL' ? (d.sleeveL ?? d.sleeve) : (d.sleeveR ?? d.sleeve), limb = limbs[arm], room = limb.room;
    if (!(len > 0.03) || !room) continue;
    const sleeveLen = Math.min(limb.path.length, Math.max(0.05, len));
    if (sleeveLen <= room.at + room.width / 2) continue;
    const sec = limb.section(room.at), r = Math.max(sec.w, sec.h) + sleeveOff;
    out.set(arm, (r * ((ELBOW_ROOM - DRAFT_ELBOW) * Math.PI) / 180) / room.width);
  }
  return out;
}

/**
 * Whether one of the draft's own darts shapes an arm's elbow (its point within
 * a tenth of the figure's height of the joint): it stands for the plan's.
 */
function ownElbowDart(draft: GarmentDraft, form: BodyFormMeasurements, arm: LimbName): boolean {
  const limb = formLimbs(form)[arm], at = limb.path.at(limb.path.jointAt), s = form.height / 1.75;
  return [...draftDarts(draft, form), ...ownRound(draft, form)].some((o) => o.apex.point && Math.hypot(o.apex.point[0] - at[0], o.apex.point[1] - at[1], o.apex.point[2] - at[2]) < 0.1 * s);
}

/** Over this much bend at a joint, a tube past it is cut round at the joint (a bent tube cannot lie flat). */
const RING_BEND = 30;

/** How much a knit gives: a bust it goes over as it is, with no dart. */
const BUST_STRETCH = 0.08;
/** A garment worn over another stands this much further off the body per layer. */
export const LAYER_GAP = 0.008;

const standOff = (ease: number, layer: number) => Math.max(0, ease) / (2 * Math.PI) + 0.004 + LAYER_GAP * layer;
/** The least a garment worn as `layer` stands off the body: what it rests at. */
export const restOff = (layer: number) => standOff(0, layer);

/**
 * The plan for a draft on a form, worn as `layer` (0 next to the body).
 * `fabric` is the garment's fabric as it is cut (its overrides applied): its
 * give and ease decide the bust, cap and elbow darts. Unset, its draft's.
 */
export function garmentPlan(draft: GarmentDraft, form: BodyFormMeasurements, layer = 0, fabric?: Pick<ClothMaterial, 'give' | 'easeIn'>): GarmentPlan {
  const d = garmentSettings(draft) as Required<GarmentDraft>;
  const mat = fabric ?? fabricMaterial(d.material);
  const L = bodyLandmarks(form), s = form.height / 1.75, limbs = formLimbs(form);
  const off = standOff(d.ease, layer);
  const covers: PartCover[] = [], cuts: GarmentCut[] = [], seams: GarmentSeam[] = [];

  // ---- Round a span of one limb: a sock, a hat, a leg warmer, a band.
  if (d.over) {
    const limb = limbs[d.over];
    const from = d.from ?? 0, to = d.to ?? 1;
    covers.push({ part: d.over, off, names: 'gore' });
    cuts.push({ kind: 'limbStart', limb: d.over, s: from * limb.length, on: [d.over], profile: edgeOf(draft, 'top')?.profile });
    if (!d.cap) cuts.push({ kind: 'limbEnd', limb: d.over, s: to * limb.length, on: [d.over], profile: edgeOf(draft, 'end')?.profile });
    seams.push({ kind: 'roundLimb', limb: d.over, n: Math.max(2, Math.round(d.gores ?? 2)), at: from * limb.length });
    if (d.opening) seams.push({ kind: 'frontOpening', on: [d.over] });
    // Cut round at a joint the limb is drafted bent at (an ankle), not one the pose bends.
    const joint = limb.path.jointAt + 0.006 * s;
    if ((limb.straight ?? limb.path).bend > RING_BEND && from * limb.length < joint && (d.cap || to * limb.length > joint)) seams.push({ kind: 'limbRing', name: 'joint', limb: d.over, s: joint });
    addDraftPlanes(draft, form, cuts, seams);
    for (const line of draftDarts(draft, form)) seams.push({ kind: 'dart', ...line });
    seams.push(...roundDarts(draft, form));
    addDrawnLines(draft, form, seams);
    return { covers, cuts, seams };
  }

  // ---- On the body: from the neck (a bodice), or from a band (at the waist
  // or at a height): down to a hem.
  const fromWaist = d.top !== 'neck';
  const waistTop = resolveGarmentHeight(d.top !== 'neck' ? (d.top ?? 'waist') : 'waist', form) - (d.legs ? 0.02 * s : 0);
  const topZ = fromWaist ? waistTop : L.hpsZ;
  const topOff = standOff(d.waistEase ?? 0.02, layer);
  // A trouser hem is down the leg hung straight (garmentShell, straightened):
  // on a form with bent knees or a wide stance that reaches L.drop below the floor.
  // A skirt or strapless gown cut from a band (`fromWaist`) keeps its full cut
  // length too — `garmentShell` pools whatever reaches below `FLOOR`, while
  // clamping at `0.06 * form.height` shortened a floor-length gown by `L.drop`
  // into a knee-length skirt whenever the wearer squatted.
  const hem = d.legs
    ? Math.max(0.06 * form.height - L.drop, waistTop - d.length)
    : fromWaist
      ? Math.max(0.06 * form.height - L.drop, waistTop - Math.max(0.03, d.length))
      : L.waistZ - Math.max(0.02, d.length);
  const armSleeve = (arm: 'armL' | 'armR') => (arm === 'armL' ? (d.sleeveL ?? d.sleeve) : (d.sleeveR ?? d.sleeve));
  const sleevedL = !fromWaist && armSleeve('armL') > 0.03;
  const sleevedR = !fromWaist && armSleeve('armR') > 0.03;
  // How each sleeve joins the body (SleeveCut). Cut on: sleeve and bodice in one, full under the arm.
  const cutOf = (arm: 'armL' | 'armR') => sleeveCut(draft, arm);
  const cutOnL = sleevedL && cutOf('armL') === 'cutOn', cutOnR = sleevedR && cutOf('armR') === 'cutOn';
  const batwing = cutOnL || cutOnR;
  // Sleeves with a seam between them and the body (set in or raglan): the cap's and elbow's darts are theirs.
  const seamedL = sleevedL && !cutOnL, seamedR = sleevedR && !cutOnR;
  // Not following the legs and reaching past the seat: hangs from the hips.
  const hangsFromHips = !d.legs && hem < L.crotchZ + 0.05;
  const hipR = form.hip / (2 * Math.PI);
  // Flared from the hips down to a hem below them (above them, nothing to flare).
  const flare = !d.legs && d.flare !== 1 && hem < L.hipZ - 0.02 * s ? { z0: L.hipZ, z1: hem, add: hipR * (d.flare - 1) } : undefined;
  const bodyParts: Part[] = ['skin', ...(d.legs ? (['legL', 'legR'] as Part[]) : [])];

  covers.push({
    part: 'skin', off, flare, names: 'frontBack',
    // Easing to its own stand-off over more the further that is: a puffer's,
    // standing well off, came in to the neck so late that its neckline at the
    // back was cut low down the shell, a hand's breadth off the neck.
    snug: { z: topZ, r: fromWaist ? undefined : L.neckRadius + topOff, off: topOff, over: 0.06 + 2 * Math.max(0, off - topOff) },
    skin: {
      hangFrom: !fromWaist && !d.fitted ? L.bustZ : undefined,
      hangTo: !fromWaist && !d.fitted && d.legs ? L.hipZ : undefined,
      downTo: hangsFromHips ? Math.min(hem, 0) - d.train - 0.1 : undefined,
    },
  });
  if (d.legs) for (const leg of ['legL', 'legR'] as const) covers.push({ part: leg, off, names: 'frontBackSide', ...legFlare(limbs[leg], form, hem, d.flare) });
  // The armholes are cut first: the seams that end on them (side, underarm)
  // are run on across them and trimmed back to where they cross.
  const armholes: GarmentSeam[] = [], underarms: GarmentSeam[] = [];
  const sleeveOff = standOff(Math.max(0.03, d.ease * 0.5), layer);
  const overElbow = elbowNeeds(draft, form, layer), pieces = sleevePieces(draft);
  for (const arm of ['armL', 'armR'] as const) {
    const len = !fromWaist ? armSleeve(arm) : 0;
    if (len > 0.03) {
      const limb = limbs[arm], cut = cutOf(arm), cutOn = cut === 'cutOn';
      const sleeveLen = Math.min(limb.path.length, Math.max(0.05, len));
      const wrist = limb.section(sleeveLen), minCuffOff = restOff(layer);
      const cuffOff = d.cuff > 0 ? Math.max(minCuffOff, d.cuff / (2 * Math.PI) - (wrist.w + wrist.h) / 2) : Math.max(minCuffOff, sleeveOff * 0.85);
      covers.push({ part: arm, off: sleeveOff, taper: { len: sleeveLen, end: cuffOff }, names: cutOn ? 'frontBack' : 'sleeve' });
      // A cut-on sleeve's cuff across its web too, where the web runs out to it (a short sleeve).
      cuts.push({ kind: 'limbEnd', limb: arm, s: sleeveLen, on: cutOn ? [arm, `web${arm.slice(3) as 'L' | 'R'}`] : [arm], profile: edgeOf(draft, 'cuff')?.profile });
      // A batwing: sleeve and body in one, the cloth strung under the upper
      // arm down the side, as deep as asked (a bulge of ease there instead
      // made a saddle between arm and body, which no flat piece can be; and
      // strung on past a bent elbow, the sheet twisted, which cannot either).
      if (cutOn) covers.push({ part: `web${arm.slice(3) as 'L' | 'R'}`, off: sleeveOff, taper: { len: sleeveLen, end: cuffOff }, names: 'frontBack', web: { limb: arm, along: Math.min(sleeveLen, limb.path.jointAt, Math.max(0.18 * s, d.armhole * 2 * s)), depth: d.armhole * s } });
      else {
        armholes.push({ kind: 'partBoundary', name: `armhole${arm.slice(3)}`, a: 'skin', b: arm, within: 0.45, ...(cut === 'raglan' ? { beyond: raglanLine(limb, neckOf(draft, form, layer).half, L.hpsZ, d.armhole * s) } : {}) });
        // Two pieces are a set-in sleeve's; a raglan's top is its shoulder.
        if (pieces === 2 && cut === 'setIn') {
          underarms.push({ kind: 'alongLimb', name: `forearm${arm.slice(3)}`, limb: arm, over: false, angle: FOREARM_SEAM, matched: true });
          underarms.push({ kind: 'alongLimb', name: `hindArm${arm.slice(3)}`, limb: arm, over: false, angle: HIND_ARM_SEAM, matched: true });
        } else underarms.push({ kind: 'alongLimb', name: `underarm${arm.slice(3)}`, limb: arm, over: false });
        if (sleeveLen > limb.path.jointAt && (limb.straight ?? limb.path).bend > RING_BEND) underarms.push({ kind: 'limbRing', name: `elbow${arm.slice(3)}`, limb: arm, s: limb.path.jointAt });
      }
    }
  }

  // ---- Openings.
  if (fromWaist) cuts.push({ kind: 'waist', z: waistTop, on: bodyParts, profile: edgeOf(draft, 'top')?.profile });
  else {
    const nf = edgeOf(draft, 'neckline', 'front'), nb = edgeOf(draft, 'neckline', 'back');
    const neck = {
      kind: 'neckline' as const, ...neckOf(draft, form, layer),
      ...(nf ? { shapeFront: nf.profile } : {}), ...(nb ? { shapeBack: nb.profile } : {}),
    };
    cuts.push(neck);
    // Lapels: the fronts cut along their roll lines, to be turned back there (garmentCollars).
    if (d.lapels && d.opening) cuts.push(...lapelCuts(d.lapels, L, neck));
  }
  // Round each arm it does not sleeve, from a band too: a strapless bodice
  // cut at a height above the armpit, not cut round the arm hanging against
  // it, ran 12 mm into it there, was pushed out as the scene began, and its
  // top folded through itself and through the sleeve of a jacket over it.
  // Where a band is lower (a waist) the cut meets no cloth.
  if (!sleevedL) cuts.push({ kind: 'armhole', limb: 'armL', extra: 0.01 * s + d.armhole * s });
  if (!sleevedR) cuts.push({ kind: 'armhole', limb: 'armR', extra: 0.01 * s + d.armhole * s });
  cuts.push({ kind: 'hem', z: hem, train: d.legs ? 0 : d.train, on: [...bodyParts, 'webL', 'webR'], profile: edgeOf(draft, 'hem')?.profile });


  // ---- Seams: front from back, everywhere but on a set-in sleeve.
  seams.push(...armholes);
  if (d.legs) seams.push({ kind: 'centre' });
  const frontBackParts: Part[] = [...bodyParts];
  if (!sleevedL || cutOnL) frontBackParts.push('armL', 'webL');
  if (!sleevedR || cutOnR) frontBackParts.push('armR', 'webR');
  seams.push({ kind: 'frontBack', on: frontBackParts });
  if (d.opening) seams.push({ kind: 'frontOpening', on: bodyParts });
  seams.push(...underarms);
  // Gores: a skirt cut in `gores` panels round, by vertical planes through the
  // hip's centre, the side seams already two of them; on a dress, from a
  // seam at the waist (a gore ending in the middle of a panel cannot lie flat).
  if (d.gores && d.gores > 2) {
    if (topZ > L.waistZ + 0.02 * s) seams.push({ kind: 'plane', name: 'waistSeam', point: [0, 0, L.waistZ], normal: [0, 0, 1], on: bodyParts as GarmentPlane['on'] });
    const c = [0, bodyFormSection(form, L.hipZ).centreY, 0];
    for (let k = 0; k < d.gores; k++) {
      const ang = (2 * Math.PI * k) / d.gores, dir = [Math.sin(ang), -Math.cos(ang), 0];
      if (Math.abs(dir[0]) > 0.98) continue; // on a side seam
      // The plane holds `dir` and z; seams the half on dir's side, the front or the back.
      seams.push({ kind: 'plane', name: `gore${k + 1}`, point: c, normal: [dir[1], -dir[0], 0], front: dir[1] < 0, x: dir[0] >= 0 ? [-0.005, 1] : [-1, 0.005], z: [-1, L.waistZ], on: bodyParts as GarmentPlane['on'] });
    }
  }
  // Darts over a bust it covers (unless the draft's own seams shape it: `darts: false`), unless the fabric gives enough to go over it as it
  // is (a knit), and always when fitted under it (garmentDarts.bodiceDarts);
  // not where one of the draft's own darts already shapes.
  const own = draftDarts(draft, form);
  const auto: GarmentDart[] = [];
  if (d.darts !== false && topZ > L.bustZ && L.bustProminence > 0.01 && (d.fitted || mat.give < BUST_STRETCH)) {
    const zBust = L.bustZ - 0.02 * s;
    const zUnder = limbs.armL.path.at(0)[2] - d.armhole * s - standOff(Math.max(0.03, d.ease * 0.5), layer) - 0.025 * s;
    // Sloped down to under a batwing's arm, it runs on onto the web, short of the shoulder.
    const slope = batwing ? Math.min(0, (zUnder - zBust) / (0.045 * s)) : 0;
    for (const spec of bodiceDarts(form, d.fitted, slope, (p, front) => seamedNear(draft, form, p, front, 0.02 * s))) {
      const [line] = dartLines([spec], form);
      if (!dartNear(own, line.apex.point, 0.04 * s)) { seams.push({ kind: 'dart', ...line }); auto.push(spec); }
    }
  }
  // A set-in sleeve's cap goes round the dome of the shoulder: eased in as
  // far as the fabric eases (garmentFullness.capEase), a dart down the top of
  // the arm for what it cannot (leather, velvet, a crisp silk; a knit gives).
  // Measured on a leather jacket's upper sleeve: 6.2% to lie flat without,
  // 3.5% with; a woven dress's short sleeve with one, 2.8%. A fabric that eases
  // only as much as a short sleeve's cap needs (a woven, CAP_NEED) gets one too:
  // a long sleeve's upper cap on a roomy body needs more, and a woven jacket's
  // and long-sleeved shirt's came out at 6.1-7.4% to lie flat, 4.2-4.5% with it.
  // A short woven sleeve's drops from 4.8% to 3.0%. Its point 0.18 of the way
  // down the arm, not 0.12: the dome runs on below where it ended, and the
  // sleeves lay flat 0.1-0.5 points better (a short woven one 2.7% -> 2.35%,
  // a dress's short sleeve 3.0% -> 2.5%, a jacket's 3.4% -> 3.2%).
  // A raglan's runs on up its shoulder to the neckline: its shoulder dart.
  if (d.darts !== false && (seamedL || seamedR) && mat.give < CAP_NEED && mat.easeIn <= CAP_NEED) {
    const capSpecs = seamedL && seamedR
      ? [{ name: 'cap', apex: { limb: 'armL' as const, along: 0.18, face: [0, 0, 1] }, direction: [-1, 0, 1], mirror: true }]
      : seamedL
        ? [{ name: 'capL', apex: { limb: 'armL' as const, along: 0.18, face: [0, 0, 1] }, direction: [-1, 0, 1] }]
        : [{ name: 'capR', apex: { limb: 'armR' as const, along: 0.18, face: [0, 0, 1] }, direction: [1, 0, 1] }];
    const lines = dartLines(capSpecs, form);
    for (const line of lines) {
      // A draft's own dart on the cap stands for it (its point anywhere down the dome).
      if (!dartNear(own, line.apex.point, 0.08 * s)) seams.push({ kind: 'dart', ...line });
    }
    // Listed as the draft lists it: the pair once, or the one alone, whichever of them the plan keeps.
    const kept = lines.filter((line) => !dartNear(own, line.apex.point, 0.08 * s));
    if (kept.length === lines.length) auto.push(...capSpecs);
    else for (const line of kept) auto.push({ name: line.name, apex: line.apex.point.slice(0, 3), ...(line.direction ? { direction: line.direction.slice(0, 3) } : {}) });
  }
  // A sleeve over the elbow is cut longer at the back there (elbow ease,
  // garmentShell), eased into its underarm seam as far as the fabric eases
  // (capEase); what it cannot ease is a dart from that seam round the back to
  // the point of the elbow, as a fitted sleeve's is (a knit gives, as at the
  // cap). A draft's own dart at the elbow stands for it.
  if (d.darts !== false && mat.give < CAP_NEED) {
    for (const [arm, need] of overElbow) {
      if (pieces === 2 && cutOf(arm as 'armL' | 'armR') === 'setIn') continue;
      if (need <= capEase(mat) || ownElbowDart(draft, form, arm)) continue;
      const limb = limbs[arm];
      // The bend's outside: away from the way the elbow turns, at the root.
      seams.push({ kind: 'limbDart', name: `elbowDart${arm.slice(3)}`, limb: arm, s: limb.path.jointAt, toward: [0, 1, 0] });
      auto.push({ name: `elbowDart${arm.slice(3)}`, apex: { limb: arm, along: 'joint', face: [0, 1, 0] }, round: true });
    }
  }
  // A cut-on sleeve's underarm, a saddle between arm and side, cannot lie flat
  // in a fabric that does not give: a diamond gusset let into the side seam
  // there (garmentInserts), cut flat, the bodices then flat without the saddle.
  // Deep under the arm too (a dolman, a batwing gown): the hollows either
  // side of its web are a saddle as well (a long woven dolman's front lay
  // flat at 5.4% without, 4.8% with; a gown's 3.8-4.0%, 3.6-3.8%).
  const autoInserts: GarmentInsert[] = [];
  if (d.inserts !== false && mat.give < CAP_NEED) {
    for (const arm of ['armL', 'armR'] as const) {
      if (arm === 'armL' ? !cutOnL : !cutOnR) continue;
      // At the top of the side seam under the arm: below the arm's root as
      // deep as the web runs, and as far again as the cloth stands off and
      // rounds the hollow (measured, a kimono's 10-13 cm below the root).
      const limb = limbs[arm], root = limb.path.at(0), webAt = Math.min(root[2] - limb.section(0).h - 0.02, root[2] - d.armhole * s);
      const near = [root[0], root[1], Math.min(root[2] - 0.12 * s, webAt - 0.06 * s)];
      autoInserts.push({ name: `gusset${arm.slice(3)}`, along: 'side', near, outline: diamondOutline(GUSSET_LENGTH * s, GUSSET_WIDTH * s) });
    }
  }
  addDraftPlanes(draft, form, cuts, seams);
  // The draft's own darts last: one may run from any seam to its apex.
  for (const line of own) seams.push({ kind: 'dart', ...line });
  seams.push(...roundDarts(draft, form));
  addDrawnLines(draft, form, seams);
  return { covers, cuts, seams, ...(auto.length ? { autoDarts: auto } : {}), ...(autoInserts.length ? { autoInserts } : {}) };
}

/**
 * A cut-on sleeve's underarm gusset, at a 1.75 m figure: along the side seam,
 * and across (a square set on its point). 120 x 120 mm, each lip opened to
 * its own side's length (strain95, a woven t-shirt, male / female): 3.7 /
 * 3.9-4.6%; 120 x 100 4.1 / 4.2-5.1%; 100 x 100 4.1 / 4.4-5.4%; without,
 * 5.1-5.3 / 5.8-7.2%. Longer, its end reached a short sleeve's cuff.
 */
export const GUSSET_LENGTH = 0.12, GUSSET_WIDTH = 0.12;

/**
 * A leg's flare (GarmentDraft.flare: round the hem over round the thigh):
 * growing along the leg to the hem from halfway down to it (about the knee,
 * on a leg to the ankle), from higher by the flare the wider it is (a
 * palazzo's from near the hip), as a skirt's grows from the hip. Started at
 * the knee whatever the flare, a 2.2 palazzo's fronts lay flat at 5.0-5.2%
 * (bells at 1.6, 4.4-4.8%); from higher, 3.6-4.2% (3.7-4.0%). Never
 * narrower than the leg at the hem with the garment's ease: asked for less
 * (a shorts' hem, round more than the thigh's share), it follows the leg.
 * Jeans' 0.7: a hem 300 -> 410 mm round on the female form, 290 -> 395 on
 * the male, where it had been the leg's own with the ease (flare did nothing
 * on legs); flat at 2.8% (2.4%), 2.7% (2.5%) for the fronts.
 */
function legFlare(limb: FormLimb, form: BodyFormMeasurements, hemZ: number, flare: number): Pick<PartCover, 'flareAlong'> {
  const line = limb.straight ?? limb.path, n = 64;
  // Where the leg, hung straight as the hem is cut, comes down to the hem.
  let sHem = limb.length;
  for (let k = 0; k <= n; k++) { const sk = (limb.length * k) / n; if (line.at(sk)[2] <= hemZ) { sHem = sk; break; } }
  const sec = limb.section(Math.min(limb.length, sHem));
  const legThere = Math.PI * (3 * (sec.w + sec.h) - Math.sqrt((3 * sec.w + sec.h) * (sec.w + 3 * sec.h)));
  const thigh = form.thigh ?? defaultLimbGirths(form).thigh, s0 = sHem / (2 * Math.max(1, flare));
  const add = (flare * thigh - legThere) / (2 * Math.PI);
  return add > 1e-4 && sHem > s0 + 0.01 ? { flareAlong: { s0, s1: sHem, add } } : {};
}

/**
 * A raglan's line, front and back alike: the plane through a point on the
 * neckline (half way out to its side, so it meets the neckline inside its
 * width) and the underside of the arm's root, `drop` lower, square to the
 * body's front; the shoulder's side of it is the sleeve's.
 */
function raglanLine(limb: ReturnType<typeof formLimbs>[LimbName], neckHalf: number, neckZ: number, drop: number): { point: number[]; normal: number[] } {
  const root = limb.path.at(0), side = Math.sign(root[0]) || 1;
  const neck = [side * 0.5 * neckHalf, 0, neckZ];
  const under = [root[0], 0, root[2] - limb.section(0).h - drop];
  const dx = under[0] - neck[0], dz = under[2] - neck[2], l = Math.hypot(dx, dz) || 1;
  return { point: under, normal: [(-side * dz) / l, 0, (side * dx) / l] };
}

/** Where a neckline is cut from the neck point: across to its side, and down the front and back. */
function neckOf(draft: GarmentDraft, form: BodyFormMeasurements, layer: number): { half: number; front: number; back: number } {
  const d = garmentSettings(draft) as Required<GarmentDraft>;
  const L = bodyLandmarks(form), s = form.height / 1.75, topOff = standOff(d.waistEase ?? 0.02, layer);
  const nf = edgeOf(draft, 'neckline', 'front'), nb = edgeOf(draft, 'neckline', 'back');
  return { half: L.neckRadius + topOff + 0.01 * s + Math.max(0, nf?.width ?? nb?.width ?? 0), front: Math.max(0.03, d.neckline) * s, back: 0.025 * s };
}

/**
 * Rise-over-run slope dz/d|x| of the neckline as it leaves the centre line
 * (`x = 0`), from its exact cut profile: 0 for the default round ellipse or a
 * square neckline, positive where the neckline climbs into a V at the centre
 * (the over front's neckline mirrors the under front's across `x = 0`).
 */
export function necklineCentreSlope(draft: GarmentDraft, form: BodyFormMeasurements, layer: number, side: 'front' | 'back' = 'front'): number {
  const d = garmentSettings(draft);
  if (d.top !== 'neck' || d.over) return 0;
  const profile = edgeOf(draft, 'neckline', side)?.profile;
  if (!profile) return 0;
  const neck = neckOf(draft, form, layer);
  const depth = side === 'front' ? neck.front : neck.back;
  const eps = 1e-4;
  return (depth / Math.max(1e-6, neck.half)) * ((profileAt(profile, 0) - profileAt(profile, eps)) / eps);
}

/** The cuts a draft's lapels make on its fronts (their roll lines), as draft `cuts` entries: what stays cut when the lapels are detached. */
export function lapelDraftCuts(draft: GarmentDraft, form: BodyFormMeasurements, layer = 0): (GarmentPlane & { name?: string })[] {
  const d = garmentSettings(draft);
  if (!d.lapels || !d.opening || d.top !== 'neck' || d.over) return [];
  return lapelCuts(d.lapels, bodyLandmarks(form), neckOf(draft, form, layer)).map((c) => { const { kind, ...pl } = c; void kind; return pl; });
}

/** The draft's own darts round a limb (GarmentDart.round), with where each apex is. */
function ownRound(draft: GarmentDraft, form: BodyFormMeasurements): { d: GarmentDart; apex: { point: number[] }; limb: LimbName }[] {
  if (!Array.isArray(draft.darts)) return [];
  return draft.darts.flatMap((d) => {
    const a = d.apex;
    if (!d.round || Array.isArray(a) || !('limb' in a) || a.limb === 'head') return [];
    if (!d.mirror) return [{ d, apex: formPlace(a, form), limb: a.limb as LimbName }];
    // A pair: on the other limb too, its face mirrored, each named by its side.
    const other = (a.limb.endsWith('L') ? `${a.limb.slice(0, -1)}R` : `${a.limb.slice(0, -1)}L`) as LimbName;
    const b = { ...a, limb: other, ...(a.face ? { face: [-a.face[0], a.face[1], a.face[2]] } : {}) };
    return [
      { d: { ...d, name: `${d.name}${a.limb.slice(-1)}` }, apex: formPlace(a, form), limb: a.limb as LimbName },
      { d: { ...d, name: `${d.name}${other.slice(-1)}`, apex: b }, apex: formPlace(b, form), limb: other },
    ];
  });
}

/** The draft's own darts round a limb, as the shell cuts them (a limbDart seam). */
function roundDarts(draft: GarmentDraft, form: BodyFormMeasurements): GarmentSeam[] {
  const limbs = formLimbs(form);
  return ownRound(draft, form).map(({ d, limb }) => {
    const a = d.apex as { limb: LimbName; along: number | 'joint' | 'apex'; dAlong?: number; face?: number[] };
    const L = limbs[limb];
    const baseS = a.along === 'joint' ? L.path.jointAt : a.along === 'apex' ? L.length : a.along * L.length;
    const sAt = Math.min(L.length, Math.max(0, baseS + (a.dAlong ?? 0)));
    return { kind: 'limbDart' as const, name: d.name, limb, s: sAt, toward: (a.face ?? L.path.tangent(sAt)).slice(0, 3) };
  });
}

/** The lines drawn on the garment that are sewn or left open, after everything else. */
function addDrawnLines(draft: GarmentDraft, form: BodyFormMeasurements, seams: GarmentSeam[]) {
  for (const line of shellLines(draft.curves, form)) if (line.kind !== 'cut') seams.push({ kind: 'curve', line });
}

/** The draft's own darts, placed on the form. */
const draftDarts = (draft: GarmentDraft, form: BodyFormMeasurements) => (Array.isArray(draft.darts) ? dartLines(draft.darts.filter((d) => !d.round), form) : []);

/**
 * Whether one of the draft's own seams (or its mirror) passes within `r` of
 * `p` (a point on the body), on that face: where it reaches, as the shell
 * cuts it (its `on`, `front`, `z` and `x`).
 */
function resolvePlane<T extends GarmentPlane>(raw: T, form: BodyFormMeasurements): Omit<T, 'point' | 'z'> & { point: number[]; z?: [number, number] } {
  const { point: _pt, z, ...rest } = raw;
  void _pt;
  return {
    ...rest,
    point: resolveGarmentPoint(raw.point, form),
    ...(z ? { z: resolveGarmentHeightRange(z as [GarmentHeight, GarmentHeight], form) } : {}),
  };
}

function seamedNear(draft: GarmentDraft, form: BodyFormMeasurements, p: number[], front: boolean, r: number): boolean {
  return (draft.seams ?? []).map((sm) => resolvePlane(sm, form)).flatMap((sm) => (sm.mirror ? [sm, mirrored(sm)] : [sm])).some((sm) => {
    if (!matchesOnMask(sm.on, 'skin', front, p[0])) return false;
    if (sm.front !== undefined && sm.front !== front) return false;
    if (sm.z && (p[2] < sm.z[0] || p[2] > sm.z[1])) return false;
    if (sm.x && (p[0] < sm.x[0] || p[0] > sm.x[1])) return false;
    const n = sm.normal, l = Math.hypot(n[0], n[1], n[2]) || 1;
    return Math.abs(((p[0] - sm.point[0]) * n[0] + (p[1] - sm.point[1]) * n[1] + (p[2] - sm.point[2]) * n[2]) / l) < r;
  });
}

/** Whether a point/triangle on `part` (and `isFront` side, horizontal `x`) matches a plane's `on` scope. */
export function matchesOnMask(on: string | string[] | undefined, part: Part, isFront: boolean, x: number): boolean {
  if (on === undefined) return true;
  const list = Array.isArray(on) ? on : [on];
  if (list.length === 0) return true;
  const isArm = part === 'armL' || part === 'armR';
  const isBody = !isArm && part !== 'head';
  for (const raw of list) {
    const token = raw.trim();
    if (token === part) return true;
    if ((token === 'torso' || token === 'body') && (part === 'skin' || part === 'webL' || part === 'webR')) return true;
    if (token === 'front' && isBody && isFront) return true;
    if (token === 'back' && isBody && !isFront) return true;
    if (token === 'frontL' && isBody && isFront && x >= -1e-4) return true;
    if (token === 'frontR' && isBody && isFront && x <= 1e-4) return true;
    if (token === 'backL' && isBody && !isFront && x >= -1e-4) return true;
    if (token === 'backR' && isBody && !isFront && x <= 1e-4) return true;
    if (token === 'sleeve' && isArm) return true;
    if (token === 'sleeveL' && part === 'armL') return true;
    if (token === 'sleeveR' && part === 'armR') return true;
  }
  return false;
}

/** Swap L/R suffix in a plane `on` scope token when mirroring across x = 0. */
const mirrorOnToken = (t: string) => (t.endsWith('L') ? `${t.slice(0, -1)}R` : t.endsWith('R') ? `${t.slice(0, -1)}L` : t);

/** A plane's mirror across the body's centre. */
function mirrored<T extends ResolvedPlane>(pl: T): T {
  const on = pl.on === undefined
    ? undefined
    : Array.isArray(pl.on)
      ? pl.on.map(mirrorOnToken)
      : mirrorOnToken(pl.on);
  return {
    ...pl,
    point: [-pl.point[0], pl.point[1], pl.point[2]],
    normal: [-pl.normal[0], pl.normal[1], pl.normal[2]],
    ...(pl.x ? { x: [-pl.x[1], -pl.x[0]] as [number, number] } : {}),
    ...(on !== undefined ? { on } : {}),
  };
}

/** The draft's own cuts and seams, after the kind's, each with its mirror image if asked (a pair named L and R). */
function addDraftPlanes(draft: GarmentDraft, form: BodyFormMeasurements, cuts: GarmentCut[], seams: GarmentSeam[]) {
  for (const raw of draft.cuts ?? []) {
    const c = resolvePlane(raw, form);
    cuts.push({ kind: 'plane', ...c });
    if (c.mirror) cuts.push({ kind: 'plane', ...mirrored(c) });
  }
  for (const raw of draft.seams ?? []) {
    const sm = resolvePlane(raw, form);
    if (!sm.mirror) { seams.push({ kind: 'plane', ...sm }); continue; }
    // Which of the pair is the wearer's left: by where it passes, else where it
    // is limited to, else the part it is on, else which way it leans. A plane
    // through x = 0 was named by its point alone, both copies R.
    const onSide = (on: GarmentPlane['on']) => { const l = on === undefined ? [] : Array.isArray(on) ? on : [on]; return l.length && l.every((t) => t.endsWith('L')) ? 1 : l.length && l.every((t) => t.endsWith('R')) ? -1 : 0; };
    const side = mirrorSide([sm.point[0], sm.x ? sm.x[0] + sm.x[1] : 0, onSide(sm.on), sm.normal[0]]);
    // Its own mirror image (a plane square across the centre): one seam.
    if (!side) { seams.push({ kind: 'plane', ...sm }); continue; }
    seams.push({ kind: 'plane', ...sm, name: `${sm.name}${side}` });
    seams.push({ kind: 'plane', ...mirrored(sm), name: `${sm.name}${side === 'L' ? 'R' : 'L'}` });
  }
}

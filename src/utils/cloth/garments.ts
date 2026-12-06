/**
 * What a garment is unless it says otherwise: ease round the body, length,
 * flare, sleeves, fit, fabric and colour. A garment is modelled in 3D from these
 * and its body form (garmentShell.ts), then cut into flat pieces
 * (garmentFlatten.ts).
 */

import type { BodyFormMeasurements, ClothPatternPrint, FabricName, GarmentDraft, GarmentFace, GarmentInterfacing, GarmentKind, GarmentLine, InterfacingKind, QuiltingPattern, SleeveCut } from '../../types/cloth';
import { CAP_NEED } from './garmentFullness';
import type { SceneNode } from '../../types/scene';
import { pieceNamePicks } from './clothNames';

type OptionalGarmentFields = 'collar' | 'lapels' | 'top' | 'legs' | 'over' | 'from' | 'to' | 'cap' | 'gores' | 'opening' | 'trims' | 'motifs' | 'waistEase' | 'elastics' | 'pockets' | 'beltLoops' | 'belt' | 'straps' | 'cords' | 'pattern' | 'cuts' | 'seams' | 'rods' | 'darts' | 'fullness' | 'edges' | 'sculpt' | 'sculptAutoDarts' | 'curves' | 'attached' | 'pressed' | 'sleeveL' | 'sleeveR' | 'sleevePieces' | 'sleeveCut' | 'sleeveCutL' | 'sleeveCutR' | 'inserts' | 'pieceFabrics' | 'pieceGrains' | 'inside' | 'lining' | 'quilting' | 'outlines' | 'interfacing';

/** Settings every garment has; what it covers (`top`, `legs`, or a tube's `over`, `from`, `to`, `cap`) says which kind it is. */
export type GarmentSettings = Required<Omit<GarmentDraft, 'garment' | 'fitTo' | 'form' | OptionalGarmentFields>> & Pick<GarmentDraft, OptionalGarmentFields>;

export const GARMENT_DEFAULTS: Record<GarmentKind, GarmentSettings> = {
  tshirt: { top: 'neck', ease: 0.1, length: 0.22, flare: 1, train: 0, sleeve: 0.2, cuff: 0, armhole: 0, neckline: 0.09, fitted: false, material: 'jersey', rgba: [0.23, 0.48, 0.83, 1] },
  dress: { top: 'neck', ease: 0.06, length: 0.55, flare: 1.5, train: 0, sleeve: 0, cuff: 0, armhole: 0, neckline: 0.13, fitted: true, material: 'woven', rgba: [0.75, 0.22, 0.3, 1] },
  skirt: { top: 'waist', waistEase: 0.02, ease: 0.04, length: 0.5, flare: 1.6, train: 0, sleeve: 0, cuff: 0, armhole: 0, neckline: 0, fitted: true, material: 'woven', rgba: [0.2, 0.25, 0.35, 1] },
  // To the floor and full, with a train and batwing sleeves cut deep from
  // the waist to a narrow cuff.
  gown: { top: 'neck', ease: 0.06, length: 1.07, flare: 3, train: 0.7, sleeve: 0.5, cuff: 0.2, armhole: 0.2, neckline: 0.15, fitted: true, material: 'taffeta', rgba: [0.42, 0.18, 0.55, 1] },
  // Worn over a shirt: roomier, to the hip, long sleeves to a fitted cuff.
  // A plain woven jacket, zipped up the front; a look (leather, studs) is the draft's.
  // Its fronts (lapels and all) fused, as a tailored jacket's are; only where its fabric is a woven (garmentInterfacing).
  jacket: { top: 'neck', opening: true, trims: [{ kind: 'zipper', along: 'opening', fastened: true }], interfacing: [{ piece: 'front' }], ease: 0.22, length: 0.24, flare: 1, train: 0, sleeve: 0.6, cuff: 0.3, armhole: 0.02, neckline: 0.11, fitted: false, material: 'woven', rgba: [0.17, 0.21, 0.3, 1] },
  // Waistband just below the waist, to the ankle, the leg tapering a little.
  // Round any span of a limb (over, from, to; capped or open): a sleeve on
  // its own, a leg warmer, a cuff.
  tube: { ease: 0.04, length: 0, flare: 1, train: 0, sleeve: 0, cuff: 0, armhole: 0, neckline: 0, fitted: false, material: 'jersey', rgba: [0.55, 0.55, 0.6, 1], over: 'armL', from: 0.3, to: 0.7, cap: false, gores: 2 },
  // Knit, close: up the calf and over the foot, closed at the toe.
  sock: { ease: 0.01, length: 0, flare: 1, train: 0, sleeve: 0, cuff: 0, armhole: 0, neckline: 0, fitted: false, material: 'jersey', rgba: [0.85, 0.85, 0.8, 1], over: 'legL', from: 0.62, to: 1, cap: true, gores: 2 },
  // A knit hat: from the brow over the crown, in six gores.
  hat: { ease: 0.02, length: 0, flare: 1, train: 0, sleeve: 0, cuff: 0, armhole: 0, neckline: 0, fitted: false, material: 'jersey', rgba: [0.75, 0.6, 0.2, 1], over: 'head', from: 0.71, to: 1, cap: true, gores: 6 },
  // Snug at the waist (loose there, they fell off the form: nothing below holds trousers up).
  trousers: { top: 'waist', legs: true, waistEase: 0.02, ease: 0.06, length: 1.0, flare: 0.7, train: 0, sleeve: 0, cuff: 0, armhole: 0, neckline: 0, fitted: true, material: 'denim', rgba: [0.16, 0.24, 0.4, 1] },
};

/** A draft with its kind's defaults under it: every setting the builder reads, whatever the draft left out. */
export function garmentSettings(draft: GarmentDraft): GarmentSettings & GarmentDraft {
  // A null is an unset field (utils/withoutNulls), and leaves the kind's default.
  const given = Object.fromEntries(Object.entries(draft).filter(([, v]) => v != null));
  return { ...GARMENT_DEFAULTS[draft.garment], ...given } as GarmentSettings & GarmentDraft;
}

/**
 * A garment's fabric by name: its draft's, else the cloth's, else its kind's.
 * The draft's is the one the editor and MCP write; the cloth's is the one a
 * garment was made with, kept for older scenes. The draft's alone left the
 * cloth's to set the weight, stretch and look while the draft's set the darts:
 * a fabric changed in the editor recut the garment but left it the old cloth.
 */
export function garmentFabricName(spec: { material?: FabricName; garment?: GarmentDraft }): FabricName {
  const d = spec.garment;
  return d?.material ?? spec.material ?? (d ? GARMENT_DEFAULTS[d.garment]?.material : undefined) ?? 'jersey';
}

/**
 * The measurements a garment is cut to: those of the form it is fitted to,
 * found by name in `nodes`; or, on no form, its own. Undefined when the form
 * it names is not there.
 */
export function garmentForm(draft: GarmentDraft, nodes: SceneNode[]): BodyFormMeasurements | undefined {
  if (!draft.fitTo) return draft.form;
  const find = (list: SceneNode[]): SceneNode | undefined => {
    for (const n of list) {
      if ((n.name || n.id) === draft.fitTo && n.bodyForm) return n;
      const c = find(n.children ?? []);
      if (c) return c;
    }
    return undefined;
  };
  return find(nodes)?.bodyForm;
}

/** The colour a piece of a garment was given of its own (pieceFabrics, last first; an attachment's), or undefined when it takes the garment's. */
export function garmentPieceRgba(draft: GarmentDraft, piece: string): number[] | undefined {
  const fab = [...(draft.pieceFabrics ?? [])].reverse().find((f) => f.rgba && pieceNamePicks(piece, f.piece));
  return fab?.rgba ?? draft.attached?.find((a) => a.name === piece)?.rgba;
}

/** A lining's settings, every one filled in. */
export interface LiningSettings {
  material: FabricName;
  rgba: number[];
  pattern?: ClothPatternPrint;
  /** Unset: what lying inside the shell takes (garmentLining's LINING_DEPTH round). */
  ease?: number;
  facing: number;
  faced?: GarmentLine[];
  turnUp: number;
  jump: number;
}

export const LINING_DEFAULTS = { material: 'taffeta' as FabricName, facing: 0.06, turnUp: 0.04, jump: 0.015 };
/** A lining's colour unless given: the garment's, this much darker. */
export const LINING_SHADE = 0.6;

/** A draft's lining with its defaults filled in, or null for an unlined garment. */
export function liningSettings(draft: GarmentDraft): LiningSettings | null {
  const l = draft.lining;
  if (!l) return null;
  const given = l === true ? {} : Object.fromEntries(Object.entries(l).filter(([, v]) => v != null));
  const c = garmentSettings(draft).rgba;
  return { ...LINING_DEFAULTS, rgba: [c[0] * LINING_SHADE, c[1] * LINING_SHADE, c[2] * LINING_SHADE, c[3] ?? 1], ...given } as LiningSettings;
}

export interface QuiltingSettings {
  pattern: QuiltingPattern;
  spacing: number;
  puff: number;
  stitch: boolean;
  panels?: string[];
}

export const QUILTING_DEFAULTS = {
  pattern: 'diamond' as QuiltingPattern,
  spacing: 0.08,
  puff: 0.012,
  stitch: true,
};

/** A draft's quilting puff settings (from `draft.quilting` or `draft.lining.quilting`), or null if unquilted. */
export function quiltingSettings(draft: GarmentDraft): QuiltingSettings | null {
  const raw = draft.quilting ?? (typeof draft.lining === 'object' && draft.lining ? draft.lining.quilting : undefined);
  if (!raw) return null;
  const given = raw === true ? {} : Object.fromEntries(Object.entries(raw).filter(([, v]) => v != null));
  const spacing = Math.max(0.01, typeof given.spacing === 'number' ? given.spacing : QUILTING_DEFAULTS.spacing);
  const puff = Math.max(0, typeof given.puff === 'number' ? given.puff : QUILTING_DEFAULTS.puff);
  return {
    ...QUILTING_DEFAULTS,
    ...given,
    spacing,
    puff,
    stitch: given.stitch !== false,
  } as QuiltingSettings;
}

/** What a garment's piece is beyond its panels and add-ons: one of its lining's pieces, or a facing. */
export type GarmentPieceRole = 'lining' | 'facing';

/** Pieces that never inherit the body lining on their inside face (collars, lapels, pockets, belts, straps, button stands). */
const UNLINED_ADDON_PIECES = ['collar', 'collarStand', 'lapel', 'pocket', 'belt', 'beltLoop', 'strap', 'buttonStand'] as const;

/**
 * How a piece's face toward the body is drawn where it is not as its
 * outside: its pieceFabrics entries' `inside` merged in order over the
 * garment's. A lining's piece and a facing are drawn the same both sides (a
 * facing's right side is the one toward the body), unless their own entry
 * says otherwise. Fronts on a lined garment with lapels use a self-fabric
 * lapel facing (and unlined add-ons like collars/pockets stay self-fabric)
 * unless an explicit `inside` or `pieceFabrics[].inside` overrides them.
 * Undefined: the same both sides.
 */
export function garmentPieceInside(draft: GarmentDraft, piece: string, role?: GarmentPieceRole): GarmentFace | undefined {
  const own = (draft.pieceFabrics ?? []).filter((f) => f.inside && pieceNamePicks(piece, f.piece)).map((f) => f.inside!);
  const q = quiltingSettings(draft);
  const hasQuiltPuff = !!q && q.puff > 0;
  const hasLapelFacing =
    Boolean(draft.lapels && garmentSettings(draft).opening) &&
    (pieceNamePicks(piece, 'front') || /^front[LR]_/.test(piece));
  const isUnlinedAddon = UNLINED_ADDON_PIECES.some((p) => pieceNamePicks(piece, p));
  const lin = !role && !hasQuiltPuff && !hasLapelFacing && !isUnlinedAddon ? liningSettings(draft) : null;
  const linFace: GarmentFace | undefined = lin
    ? { rgba: lin.rgba, material: lin.material, ...(lin.pattern ? { pattern: lin.pattern } : {}) }
    : undefined;
  const base = role ? undefined : draft.inside;
  const merged = Object.assign({}, linFace, base, ...own) as GarmentFace;
  return merged.rgba || merged.pattern || merged.material ? merged : undefined;
}

/**
 * How many pieces a draft's set-in sleeves are cut in: as asked, else one.
 * Two lie flatter than one with its elbow dart, but worn are no surer: on an
 * 80 degree elbow, the sleeves' strain p99 8.7% against 8.9% on a shawl-
 * collared jacket, 10.5% against 9.0% on the shirt and jacket preset's jacket
 * (the under sleeve held up under the arm, and the hind-arm seam just above
 * the elbow). Flat (strain95, 80 / 15 degrees), a woven jacket's sleeve in
 * one piece 3.5 / 4.3%, in two 2.8-3.2 / 3.2-4.0% (plain, no ease or darts,
 * 3.2 / 4.4%); leather 3.8 / 4.6% against 2.8-3.4 / 3.6-4.0% (3.3 / 4.5%).
 */
export function sleevePieces(draft: GarmentDraft): 1 | 2 {
  return draft.sleevePieces === 2 ? 2 : 1;
}

/** Every way a sleeve can join the body, checked at the door (clothValidate). */
export const SLEEVE_CUTS: readonly SleeveCut[] = ['setIn', 'raglan', 'cutOn'];

/**
 * How a draft's sleeve on an arm joins the body: as asked for that side, else
 * for both, else cut on where the armhole is cut deep (a batwing, as drafts
 * said it before there was a cut to choose), else set in.
 */
export function sleeveCut(draft: GarmentDraft, arm: 'armL' | 'armR'): SleeveCut {
  const own = arm === 'armL' ? draft.sleeveCutL : draft.sleeveCutR;
  return own ?? draft.sleeveCut ?? ((garmentSettings(draft).armhole ?? 0) > 0.05 ? 'cutOn' : 'setIn');
}

/**
 * The pieces a garment fuses to interfacing: its draft's list; unset, its
 * collar and stand and what its kind fuses (a jacket's fronts), when its
 * fabric (as cut) is a woven, giving under CAP_NEED. A knit gives and is not
 * fused unless asked.
 */
export function garmentInterfacing(draft: GarmentDraft, fabric: { give: number }): GarmentInterfacing[] {
  if (draft.interfacing) return draft.interfacing;
  return fabric.give < CAP_NEED ? [...FUSED_ALWAYS, ...(GARMENT_DEFAULTS[draft.garment]?.interfacing ?? [])] : [];
}

/** What every woven garment fuses: its collar and collar stand, as every shirt's and jacket's are. */
const FUSED_ALWAYS: GarmentInterfacing[] = [{ piece: 'collar' }, { piece: 'collarStand' }];

/** What a piece is fused to, by its name (the last entry naming it), if anything. */
export function interfacingOf(list: GarmentInterfacing[], piece: string): InterfacingKind | undefined {
  const e = [...list].reverse().find((f) => pieceNamePicks(piece, f.piece));
  return e ? e.kind ?? 'woven' : undefined;
}

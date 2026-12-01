// ---------------------------------------------------------------------------
// What a casting is poured in: one list, data only
// ---------------------------------------------------------------------------
//
// The rigid mold, the silicone pour box and the metal pattern each used to
// keep their own list, and the liner check branched on material names. Every
// fact a dialog or a check needs is a field here instead, so a new material
// is one entry and no code.
//
// Figures are the usual hobby ones, rounded: a brand's data sheet beats them,
// and the dialogs say "about".

/** Every material a mold or pattern in Mesh can be poured in. */
export type CastMaterialId =
  | 'epoxy'
  | 'polyurethane'
  | 'platinum'
  | 'tin'
  | 'wax'
  | 'chocolate'
  | 'water'
  | 'plaster'
  | 'concrete'
  | 'jesmonite'
  | 'porcelain-slip'
  | 'stoneware-slip'
  | 'earthenware-slip'
  | 'aluminium'
  | 'brass'
  | 'bronze'
  | 'silver';

/** How it is mixed, by weight: two parts A:B, or a powder into water. */
export type CastMix =
  | { kind: 'ab'; a: number; b: number }
  | {
      kind: 'powder';
      powder: number;
      water: number;
      /**
       * The wet mix's density, g/cm³, where it is not the cured piece's: what
       * fills the mold is slurry, and plaster dries out of it lighter. Split
       * from the cured weight, a plaster pour was weighed out a quarter short.
       */
      wetDensityGcm3?: number;
    };

/**
 * A note that applies when its conditions hold. `{ml}`, `{mold}` and `{softenC}`
 * in the text are replaced by the pour's volume and the mold's filament/softening temperature.
 */
export interface CastMaterialWarning {
  text: string;
  /** Only when the pour is bigger than this, ml. */
  aboveMl?: number;
  /** Only when the pour is at most this, ml. */
  atMostMl?: number;
  /** Only in a printed mold (`mold.pla === true`). */
  inPla?: boolean;
  /** Only in a non-printed mold (`mold.pla === false`, e.g. silicone). */
  inNonPla?: boolean;
  /** Only when the printed mold's `softenC` is below this temperature, °C. */
  maxSoftenC?: number;
  /** Only when the printed mold's `softenC` is at least this temperature, °C. */
  minSoftenC?: number;
  /** Only when paired with a hygroscopic water-soluble liner (PVA or BVOH). */
  inWaterSolubleLiner?: boolean;
}

export interface CastMaterial {
  id: CastMaterialId;
  label: string;
  /**
   * The thinnest section it fills and survives demolding at, mm: a rule of
   * thumb for a hand pour. Resin flows into a millimetre; plaster and
   * Jesmonite want three; concrete's aggregate wants ten; sand-cast
   * aluminium three, investment silver one.
   */
  minSectionMm: number;
  /**
   * The narrowest a mold's sprue may be where it enters the cavity, mm. Below
   * about 3.5 mm a bubble of air in an upright tube of resin cannot rise past
   * the liquid (surface tension holds it: Bretherton), so a pour into a 4 mm
   * sprue sat in the funnel and never went in; thicker pours want more for
   * the flow. Printed holes also come out a few tenths small.
   */
  sprueNeckMm: number;
  /**
   * The narrowest upright passage a bubble of air can rise through this
   * liquid, mm: about 3.4 x its capillary length (Bretherton). Narrower, and
   * liquid poured in from above seals the passage, so the air under it stays
   * and the liquid stays out (pourFill.ts).
   */
  bubbleRiseMm: number;
  /** Of the cured or frozen piece, g/cm³. */
  densityGcm3: number;
  /** Linear contraction a pattern is grown by, %. Given where it is designed for (metals). */
  shrinkPercent?: number;
  /** Rough pouring temperature, °C. Left out for what pours at room temperature. */
  pourC?: number;
  mix?: CastMix;
  /** Plain workshop guidance when Part A:B ratios vary across brands instead of one fixed ratio. */
  mixNote?: string;
  /** It cures in water, so it dissolves a PVA liner. */
  waterBased: boolean;
  /**
   * It melts at room temperature, or is food: hours in a liner's solvent
   * bath ruin it, so no dissolvable liner takes it.
   */
  meltsInBath?: true;
  /** How a rigid printed mold is poured and released for this material (CastingGuide). */
  rigidGuide?: 'resin' | 'fast-resin' | 'slurry' | 'hot-melt' | 'temper' | 'freeze' | 'addition-silicone' | 'condensation-silicone';
  /**
   * Poured from the top of a closed mold unless asked otherwise: a mineral
   * slurry carries sand or aggregate that settles in, and jams, a runner
   * under the cavity, and it starts to set before it has climbed the far side.
   */
  pourFromTop?: true;
  /** Poured into a sand or investment mold, from a printed pattern. */
  metal: boolean;
  /** It can make a silicone mold itself, and it sticks to one. */
  silicone: boolean;
  /**
   * Clay slip: poured into a plaster mold, which drinks its water so a wall
   * builds on the cavity, and the rest poured out. Only the Slip Cast tab
   * takes it. `shrinkPercent` is then wet to fired, which the mold grows by.
   */
  slip?: true;
  /**
   * What the piece looks like when it is simulated, rgba 0..1: a clear resin
   * or ice is drawn see-through. Drawing only; alpha takes nothing from the physics.
   */
  rgba: [number, number, number, number];
  warnings: CastMaterialWarning[];
}

/**
 * Plaster at 100:70, g/cm³: 100 g of powder is 38 cm³ (its particles are
 * 2.63 g/cm³), with 70 cm³ of water, 170 g in 108 cm³.
 */
const PLASTER_SLURRY_GCM3 = 170 / (100 / 2.63 + 70);

/** PLA starts to soften about here, °C: the hottest pour a printed mold takes. */
export const PLA_SOFTEN_C = 60;

export const CAST_MATERIALS: CastMaterial[] = [
  {
    id: 'epoxy', label: 'Epoxy resin', minSectionMm: 1.0, sprueNeckMm: 6, bubbleRiseMm: 3.5, densityGcm3: 1.15,
    rigidGuide: 'resin',
    mixNote: 'Hobby epoxy ratios vary by brand (craft resins are often 1:1 by volume / ~2:1 by weight; deep-pour resins 2:1 or 3:1) — check your bottle.',
    waterBased: false, metal: false, silicone: false, rgba: [0.93, 0.94, 0.88, 0.6],
    warnings: [
      {
        aboveMl: 200,
        inPla: true,
        maxSoftenC: 90,
        text: 'A {ml} ml epoxy pour may exceed {mold}\'s ~{softenC} °C softening point during cure; pour in layers or use deep-pour epoxy (and check your bottle\'s Part A:B ratio — often 1:1 by volume or ~2:1 by weight).',
      },
      {
        aboveMl: 200,
        inPla: true,
        minSoftenC: 90,
        text: 'A {ml} ml pour of standard casting epoxy heats strongly as it cures ({mold} holds to ~{softenC} °C, but thick sections can still yellow or crack); use deep-pour epoxy or pour in layers, and check your bottle\'s mix ratio.',
      },
      {
        aboveMl: 200,
        inNonPla: true,
        text: 'A {ml} ml pour of standard casting epoxy heats strongly as it cures (especially in insulating silicone, which can yellow or crack); use deep-pour epoxy or pour in layers, and check your bottle\'s mix ratio (often 1:1 by volume or ~2:1 by weight).',
      },
    ],
  },
  {
    id: 'polyurethane', label: 'Polyurethane resin', minSectionMm: 1.0, sprueNeckMm: 6, bubbleRiseMm: 3.5, densityGcm3: 1.05,
    rigidGuide: 'fast-resin',
    mixNote: 'Check your bottle\'s Part A:B ratio (often 1:1 by weight or volume) and keep tooling bone-dry — trace moisture makes polyurethane foam.',
    waterBased: false, metal: false, silicone: false, rgba: [0.93, 0.9, 0.82, 1],
    warnings: [
      {
        inWaterSolubleLiner: true,
        text: 'Polyurethane resin foams on contact with trace moisture, which {mold} pulls from the air; dry the liner thoroughly right before pouring, or use HIPS, PVB or silicone instead.',
      },
      {
        aboveMl: 150,
        inPla: true,
        maxSoftenC: 90,
        text: 'A {ml} ml polyurethane pour cures fast and hot enough to soften {mold} (~{softenC} °C), and foams if damp; use a slow-set resin or thinner lifts.',
      },
      {
        aboveMl: 150,
        inPla: true,
        minSoftenC: 90,
        text: 'A {ml} ml polyurethane pour cures fast and hot in thick sections (and foams if damp); use a slow-set resin and dry tooling.',
      },
      {
        aboveMl: 150,
        inNonPla: true,
        text: 'A {ml} ml polyurethane pour cures fast and hot in thick sections, and foams on contact with moisture; use a slow-set resin and keep the mold dry.',
      },
    ],
  },
  {
    id: 'platinum', label: 'Platinum-cure silicone', minSectionMm: 1.5, sprueNeckMm: 8, bubbleRiseMm: 3.2, densityGcm3: 1.08, mix: { kind: 'ab', a: 1, b: 1 },
    rigidGuide: 'addition-silicone',
    waterBased: false, metal: false, silicone: true, rgba: [0.9, 0.94, 0.92, 0.6],
    warnings: [
      {
        text: 'Platinum-cure silicone suffers cure inhibition on contact with SLA/UV photopolymer resin, sulfur clay, tin-cure silicone, latex gloves, or amine epoxies (FDM PLA/PETG/ABS is safe). Degas under vacuum or pour in a thin, high stream to minimize bubbles.',
      },
    ],
  },
  {
    id: 'tin', label: 'Tin-cure silicone', minSectionMm: 1.5, sprueNeckMm: 8, bubbleRiseMm: 3.2, densityGcm3: 1.15, mix: { kind: 'ab', a: 10, b: 1 },
    rigidGuide: 'condensation-silicone',
    waterBased: false, metal: false, silicone: true, rgba: [0.95, 0.76, 0.78, 1],
    warnings: [
      {
        text: 'Tin-cure (condensation) silicone releases trace alcohol while curing and shrinks slightly (~0.5–1%). Mix in a ventilated area and degas or pour in a thin stream; do not reuse tin-cure tooling for platinum-cure silicone.',
      },
    ],
  },
  { id: 'wax', label: 'Wax', minSectionMm: 1.5, sprueNeckMm: 5, bubbleRiseMm: 3.2, densityGcm3: 0.9, pourC: 70, rigidGuide: 'hot-melt', waterBased: false, metal: false, silicone: false, rgba: [0.98, 0.94, 0.82, 0.9], warnings: [] },
  {
    id: 'chocolate', label: 'Chocolate', minSectionMm: 2.0, sprueNeckMm: 8, bubbleRiseMm: 4, densityGcm3: 1.3, pourC: 31, meltsInBath: true, rigidGuide: 'temper', waterBased: false, metal: false, silicone: false, rgba: [0.36, 0.2, 0.1, 1],
    warnings: [],
  },
  {
    id: 'water', label: 'Water (ice)', minSectionMm: 2.0, sprueNeckMm: 5, bubbleRiseMm: 5.3, densityGcm3: 0.92, meltsInBath: true, rigidGuide: 'freeze', waterBased: true, metal: false, silicone: false, rgba: [0.86, 0.93, 0.98, 0.6],
    warnings: [],
  },
  { id: 'plaster', label: 'Plaster', minSectionMm: 3.0, sprueNeckMm: 8, bubbleRiseMm: 5, densityGcm3: 1.2, mix: { kind: 'powder', powder: 100, water: 70, wetDensityGcm3: PLASTER_SLURRY_GCM3 }, pourFromTop: true, rigidGuide: 'slurry', waterBased: true, metal: false, silicone: false, rgba: [0.97, 0.97, 0.95, 1], warnings: [] },
  { id: 'concrete', label: 'Concrete', minSectionMm: 10.0, sprueNeckMm: 15, bubbleRiseMm: 10, densityGcm3: 2.4, pourFromTop: true, rigidGuide: 'slurry', waterBased: true, metal: false, silicone: false, rgba: [0.62, 0.62, 0.6, 1], warnings: [] },
  { id: 'jesmonite', label: 'Jesmonite', minSectionMm: 3.0, sprueNeckMm: 8, bubbleRiseMm: 5, densityGcm3: 1.9, mix: { kind: 'powder', powder: 2.5, water: 1 }, pourFromTop: true, rigidGuide: 'slurry', waterBased: true, metal: false, silicone: false, rgba: [0.92, 0.9, 0.86, 1], warnings: [] },
  // Densities are of the fired body; shrink is linear, wet to fired, typical of each.
  { id: 'porcelain-slip', label: 'Porcelain slip', minSectionMm: 2.0, sprueNeckMm: 20, bubbleRiseMm: 6, densityGcm3: 2.4, shrinkPercent: 13, waterBased: true, metal: false, silicone: false, slip: true, rgba: [0.97, 0.96, 0.94, 1], warnings: [] },
  { id: 'stoneware-slip', label: 'Stoneware slip', minSectionMm: 2.5, sprueNeckMm: 20, bubbleRiseMm: 6, densityGcm3: 2.3, shrinkPercent: 12, waterBased: true, metal: false, silicone: false, slip: true, rgba: [0.78, 0.74, 0.68, 1], warnings: [] },
  { id: 'earthenware-slip', label: 'Earthenware slip', minSectionMm: 2.5, sprueNeckMm: 20, bubbleRiseMm: 6, densityGcm3: 2.0, shrinkPercent: 7, waterBased: true, metal: false, silicone: false, slip: true, rgba: [0.76, 0.45, 0.3, 1], warnings: [] },
  { id: 'aluminium', label: 'Aluminium', minSectionMm: 3.0, sprueNeckMm: 10, bubbleRiseMm: 8, densityGcm3: 2.7, shrinkPercent: 1.3, pourC: 720, waterBased: false, metal: true, silicone: false, rgba: [0.78, 0.8, 0.83, 1], warnings: [] },
  { id: 'brass', label: 'Brass', minSectionMm: 2.5, sprueNeckMm: 10, bubbleRiseMm: 8, densityGcm3: 8.5, shrinkPercent: 1.5, pourC: 1000, waterBased: false, metal: true, silicone: false, rgba: [0.8, 0.66, 0.3, 1], warnings: [] },
  { id: 'bronze', label: 'Bronze', minSectionMm: 2.5, sprueNeckMm: 10, bubbleRiseMm: 8, densityGcm3: 8.8, shrinkPercent: 1.5, pourC: 1150, waterBased: false, metal: true, silicone: false, rgba: [0.72, 0.48, 0.25, 1], warnings: [] },
  { id: 'silver', label: 'Silver', minSectionMm: 1.0, sprueNeckMm: 8, bubbleRiseMm: 7, densityGcm3: 10.5, shrinkPercent: 1.6, pourC: 1000, waterBased: false, metal: true, silicone: false, rgba: [0.86, 0.87, 0.89, 1], warnings: [] },
];

/** Names an older version accepted, and what they mean now. */
const ALIASES: Record<string, CastMaterialId> = { silicone: 'platinum' };

const BY_ID = new Map(CAST_MATERIALS.map((m) => [m.id, m]));

/** The id a name stands for, aliases included, or null. */
export function resolveCastMaterial(value: unknown): CastMaterialId | null {
  if (typeof value !== 'string') return null;
  const id = Object.hasOwn(ALIASES, value) ? ALIASES[value] : value;
  return BY_ID.has(id as CastMaterialId) ? (id as CastMaterialId) : null;
}

export function isCastMaterialId(value: unknown): value is CastMaterialId {
  return typeof value === 'string' && BY_ID.has(value as CastMaterialId);
}

export function castMaterial(id: CastMaterialId): CastMaterial {
  return BY_ID.get(id)!;
}

/** A metal, whose shrink and pour temperature are always given. */
export type CastMetal = CastMaterial & { shrinkPercent: number; pourC: number };

export const CAST_METALS: CastMetal[] = CAST_MATERIALS.filter((m): m is CastMetal => m.metal);

/** The metal with this id, or the first one. */
export function castMetal(id: string): CastMetal {
  return CAST_METALS.find((m) => m.id === id) ?? CAST_METALS[0];
}

/** The silicones a mold can be poured in. */
export type SiliconeId = Extract<CastMaterialId, 'platinum' | 'tin'>;

export const SILICONES: CastMaterial[] = CAST_MATERIALS.filter((m) => m.silicone);

/** The clay slips a plaster mold is cast in. */
export const SLIPS: CastMaterial[] = CAST_MATERIALS.filter((m) => m.slip);

export function isSlipId(value: unknown): value is CastMaterialId {
  return isCastMaterialId(value) && Boolean(castMaterial(value).slip);
}

export function isSiliconeId(value: unknown): value is SiliconeId {
  return isCastMaterialId(value) && castMaterial(value).silicone;
}

/** Which way a closed mold is filled when nobody says: from the bottom, but a slurry from the top. */
export function defaultSprueFeed(id: CastMaterialId): 'bottom' | 'top' {
  return castMaterial(id).pourFromTop ? 'top' : 'bottom';
}

/** What a piece of this volume weighs, grams. */
export function castWeightG(id: CastMaterialId, volumeMm3: number): number {
  return (volumeMm3 / 1000) * castMaterial(id).densityGcm3;
}

/**
 * The weighed-out parts of a mix for a piece weighing this many grams cured
 * (castWeightG), or null when it is not mixed. A slurry that dries lighter is
 * weighed out as the wet mix that fills the same volume.
 */
export function mixGrams(id: CastMaterialId, curedGrams: number): { a: number; b: number; aLabel: string; bLabel: string } | null {
  const m = castMaterial(id);
  const mix = m.mix;
  if (!mix) return null;
  const [a, b] = mix.kind === 'ab' ? [mix.a, mix.b] : [mix.powder, mix.water];
  const grams = mix.kind === 'powder' && mix.wetDensityGcm3 ? (curedGrams * mix.wetDensityGcm3) / m.densityGcm3 : curedGrams;
  return {
    a: (grams * a) / (a + b),
    b: (grams * b) / (a + b),
    aLabel: mix.kind === 'ab' ? 'A' : 'powder',
    bLabel: mix.kind === 'ab' ? 'B' : 'water',
  };
}

/** The notes that apply to this pour, in this kind of mold. */
export function castMaterialWarnings(
  id: CastMaterialId,
  volumeMl: number,
  /** `pla`: a printed mold. `softenC`, `name`, and `waterSoluble` say what it is printed in (default PLA, 60 °C). */
  mold: { pla: boolean; softenC?: number; name?: string; waterSoluble?: boolean },
): string[] {
  const m = castMaterial(id);
  const out: string[] = [];
  const soften = mold.softenC ?? PLA_SOFTEN_C;
  const moldLabel = mold.name ?? 'PLA';
  const hygroscopicLiner = Boolean(mold.waterSoluble) || /\b(PVA|BVOH)\b/i.test(mold.name ?? '');
  if (mold.pla && m.pourC !== undefined && m.pourC > soften) {
    out.push(`Pour ${m.label} below ~${soften} °C to avoid softening a ${moldLabel} mold.`);
  }
  for (const w of m.warnings) {
    if (w.inPla && !mold.pla) continue;
    if (w.inNonPla && mold.pla) continue;
    if (w.maxSoftenC !== undefined && !(soften < w.maxSoftenC)) continue;
    if (w.minSoftenC !== undefined && !(soften >= w.minSoftenC)) continue;
    if (w.inWaterSolubleLiner && !hygroscopicLiner) continue;
    if (w.aboveMl !== undefined && !(volumeMl > w.aboveMl)) continue;
    if (w.atMostMl !== undefined && !(volumeMl <= w.atMostMl)) continue;
    out.push(
      w.text
        .replace(/\{ml\}/g, String(Math.round(volumeMl)))
        .replace(/\{mold\}/g, moldLabel)
        .replace(/\{softenC\}/g, String(soften)),
    );
  }
  return out;
}

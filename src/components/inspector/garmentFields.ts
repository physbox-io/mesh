import type { ClothMaterialName, FormLimbName, GarmentDraft, GarmentKind } from '../../types/cloth';
import { FABRIC_INFO } from '../../utils/cloth/clothFabricData';
import type { GarmentSettings } from '../../utils/cloth/garments';

/**
 * The Garment card's controls: each a draft field (the same one MCP sets,
 * with the same default, the kind's in GARMENT_DEFAULTS), its range and when
 * it applies. Lengths are stored in metres and shown in mm.
 */
export type DraftUnit = 'mm' | '%' | '×' | '';

export interface DraftSliderField {
  key: keyof GarmentDraft & keyof GarmentSettings;
  label: string;
  tip: string;
  min: number;
  max: number;
  step: number;
  unit: DraftUnit;
  /** Whether it applies to a draft with these settings. */
  shows: (s: GarmentSettings & GarmentDraft) => boolean;
  /** What it shows when the draft leaves it unset, if not the kind's default (a side's sleeve: the sleeve). */
  unset?: (s: GarmentSettings & GarmentDraft) => number;
}

const tube = (s: GarmentSettings & GarmentDraft) => !!s.over;
const fromNeck = (s: GarmentSettings & GarmentDraft) => !s.over && s.top === 'neck';
const fromBand = (s: GarmentSettings & GarmentDraft) => !s.over && s.top !== 'neck';
const body = (s: GarmentSettings & GarmentDraft) => !s.over;
/** Each sleeve set on its own (`sleeveL`/`sleeveR`), the one Sleeve length then only for a side left unset. */
export const sleevesApart = (s: GarmentSettings & GarmentDraft) => s.sleeveL !== undefined || s.sleeveR !== undefined;
/** Whether it has a sleeve on either side. */
export const hasSleeves = (s: GarmentSettings & GarmentDraft) => Math.max(s.sleeveL ?? s.sleeve, s.sleeveR ?? s.sleeve) > 0;

export const DRAFT_SLIDERS: DraftSliderField[] = [
  { key: 'length', label: 'Length', tip: 'Hem below the waist (trousers: waistband to hem). Past the floor, it lies on it.', min: 0.05, max: 1.6, step: 0.005, unit: 'mm', shows: body },
  { key: 'ease', label: 'Ease', tip: 'Room over the body: extra circumference at chest, waist and hip. Below zero, a stretch fit.', min: -0.12, max: 0.4, step: 0.005, unit: 'mm', shows: () => true },
  { key: 'waistEase', label: 'Waist ease', tip: 'Room round the waistband itself: snug, so it holds up.', min: 0, max: 0.1, step: 0.002, unit: 'mm', shows: fromBand },
  { key: 'flare', label: 'Flare', tip: 'Hem round over hip round (trousers: hem over thigh). 1 hangs straight.', min: 0.5, max: 4, step: 0.05, unit: '×', shows: body },
  { key: 'train', label: 'Train', tip: 'Extra length at the centre back, tapering off to the sides.', min: 0, max: 1.5, step: 0.01, unit: 'mm', shows: body },
  { key: 'neckline', label: 'Neckline', tip: 'How far the front neckline drops below the neck point.', min: 0, max: 0.3, step: 0.005, unit: 'mm', shows: fromNeck },
  { key: 'sleeve', label: 'Sleeve', tip: 'From the shoulder point; 0 for sleeveless.', min: 0, max: 0.75, step: 0.005, unit: 'mm', shows: (s) => fromNeck(s) && !sleevesApart(s) },
  { key: 'sleeveL', label: 'Left sleeve', tip: 'The wearer\'s left sleeve, from the shoulder point; 0 for none on that side.', min: 0, max: 0.75, step: 0.005, unit: 'mm', shows: (s) => fromNeck(s) && sleevesApart(s), unset: (s) => s.sleeve },
  { key: 'sleeveR', label: 'Right sleeve', tip: 'The wearer\'s right sleeve, from the shoulder point; 0 for none on that side.', min: 0, max: 0.75, step: 0.005, unit: 'mm', shows: (s) => fromNeck(s) && sleevesApart(s), unset: (s) => s.sleeve },
  { key: 'cuff', label: 'Cuff', tip: 'Round the sleeve at its end; 0 for as wide as the sleeve.', min: 0, max: 0.4, step: 0.005, unit: 'mm', shows: (s) => fromNeck(s) && hasSleeves(s) },
  { key: 'armhole', label: 'Armhole drop', tip: 'Sleeveless: the armhole cut this much deeper. Cut-on sleeve: how far below the arm it runs into the side (deep, a dolman). Raglan: its seams meet this much lower.', min: 0, max: 0.3, step: 0.005, unit: 'mm', shows: fromNeck },
  { key: 'from', label: 'From', tip: 'Where along the limb it starts: 0 at the root, 100% at its end (toe, fingertips, crown).', min: 0, max: 1, step: 0.01, unit: '%', shows: tube },
  { key: 'to', label: 'To', tip: 'Where along the limb it ends.', min: 0, max: 1, step: 0.01, unit: '%', shows: tube },
  { key: 'gores', label: 'Panels', tip: 'Panels (gores) round it: 2 for front and back, more for a gored skirt, dress or crowned hat.', min: 1, max: 16, step: 1, unit: '', shows: (s) => !!s.over || !s.legs, unset: () => 2 },
];

export const DRAFT_SWITCHES: { key: 'opening' | 'fitted' | 'legs' | 'cap'; label: string; tip: string; shows: (s: GarmentSettings & GarmentDraft) => boolean }[] = [
  { key: 'opening', label: 'Open front', tip: 'Open down the centre front, its edges unsewn (a jacket, buttoned skirt, fly front); buttons or a zip close it.', shows: () => true },
  { key: 'fitted', label: 'Fitted', tip: 'Shaped to the body under the bust with darts; off, it hangs straight from its widest above.', shows: body },
  { key: 'legs', label: 'Legs', tip: 'Follows each leg down (trousers) instead of hanging past them (a skirt).', shows: fromBand },
  { key: 'cap', label: 'Closed end', tip: 'Closed over the far end (a sock toe, a hat crown).', shows: tube },
];

export const GARMENT_KINDS: { id: GarmentKind; label: string }[] = [
  { id: 'tshirt', label: 'T-shirt' }, { id: 'dress', label: 'Dress' }, { id: 'skirt', label: 'Skirt' }, { id: 'gown', label: 'Gown' },
  { id: 'jacket', label: 'Jacket' }, { id: 'trousers', label: 'Trousers' }, { id: 'tube', label: 'Tube (sleeve, leg warmer)' },
  { id: 'sock', label: 'Sock' }, { id: 'hat', label: 'Hat' },
];

/** The built-in fabrics as the editor names them (the pickers add the scene's own: FabricSelect). */
export const FABRICS: { id: ClothMaterialName; label: string }[] = (Object.keys(FABRIC_INFO) as ClothMaterialName[]).map((id) => ({ id, label: FABRIC_INFO[id].label }));

export const LIMBS: { id: FormLimbName; label: string }[] = [
  { id: 'armL', label: 'Left arm' }, { id: 'armR', label: 'Right arm' }, { id: 'legL', label: 'Left leg' }, { id: 'legR', label: 'Right leg' }, { id: 'head', label: 'Head' },
];

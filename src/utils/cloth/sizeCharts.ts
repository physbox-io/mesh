/**
 * Standard size charts: the body measurements each size on a label stands
 * for, by system (UK, US, EU) and figure. Data only: bodyFormSize.ts reads
 * them into a form's measurements, and derives what a chart does not give
 * (neck, shoulders, arms, underbust) from the figure's proportions.
 *
 * Every girth here is a body measurement (not a garment's), in metres, as a
 * tape reads it. Sources:
 *
 * - Women, US (misses 2-20): ASTM D5585-95 (R2001), Standard Table of Body
 *   Measurements for Adult Female Misses Figure Type, Sizes 2-20, Table 1,
 *   bust / waist / hip in inches, for heights 5 ft 3 1/2 in to 5 ft 8 in
 *   (built here at 5 ft 5 1/2 in, the reference height of D5585-11).
 * - Women, EU (34-50) and UK (6-22): EN 13402-3:2017, Size designation of
 *   clothes, Part 3: body measurements and intervals, women's dress sizes
 *   (drop -16 cm): the design values of bust / waist / hip. EU designations are
 *   the continental (German DOB) ones laid on those rows (bust 88 = 38); UK
 *   designations as UK retail tables lay them on the same rows (bust 88 = 12;
 *   BS 3666:1982 defines UK sizes by bust and hip in the same 4-5 cm steps).
 *   Height 168 cm, EN 13402-3's middle women's height.
 * - Men (UK / US chest 34-50 in, EU 44-60): EN 13402-3:2017 men's chest and
 *   waist (drop -12 cm); a UK or US size is the chest in inches (ASTM D6240
 *   designates men's sizes by chest the same way), an EU size half the chest
 *   in cm. Hip (seat) is not in those tables: it is the figure's own
 *   proportion of the chest. Height 178 cm.
 */

import type { BodyFigure } from '../../types/cloth';

export type SizeSystem = 'UK' | 'US' | 'EU';

export interface SizeRow {
  /** The size as labelled, without the system: '12', '40'. */
  label: string;
  chest: number;
  /** Unset: the figure's own proportion of the chest. */
  waist?: number;
  hip?: number;
}

export interface SizeChart {
  figure: BodyFigure;
  system: SizeSystem;
  /** Where its numbers come from. */
  source: string;
  /** The height its sizes are built at, metres. */
  height: number;
  /** Smallest first. */
  sizes: SizeRow[];
}

const IN = 0.0254, CM = 0.01;

/** Women's rows of EN 13402-3 (bust, waist, hip, cm), from bust 76. */
const EN_WOMEN: [number, number, number][] = [
  [76, 60, 84], [80, 64, 88], [84, 68, 92], [88, 72, 96], [92, 76, 100], [96, 80, 104],
  [100, 84, 108], [104, 88, 112], [110, 94, 117], [116, 100, 122],
];
const enWomen = (labels: string[], from: number): SizeRow[] =>
  labels.map((label, i) => { const [b, w, h] = EN_WOMEN[from + i]; return { label, chest: b * CM, waist: w * CM, hip: h * CM }; });

/** ASTM D5585-95 Table 1, misses: size, bust, waist, hip, inches. */
const ASTM_D5585: [string, number, number, number][] = [
  ['2', 32, 24, 34.5], ['4', 33, 25, 35.5], ['6', 34, 26, 36.5], ['8', 35, 27, 37.5], ['10', 36, 28, 38.5],
  ['12', 37.5, 29.5, 40], ['14', 39, 31, 41.5], ['16', 40.5, 32.5, 43], ['18', 42.5, 34.5, 45], ['20', 44.5, 36.5, 47],
];

/** Men: chest in inches 34-50, the waist EN 13402-3's 12 cm drop. */
const menInches = (): SizeRow[] => Array.from({ length: 9 }, (_, i) => {
  const chest = (34 + 2 * i) * IN;
  return { label: String(34 + 2 * i), chest, waist: chest - 12 * CM };
});

export const SIZE_CHARTS: SizeChart[] = [
  {
    figure: 'female', system: 'UK', height: 1.68,
    source: 'EN 13402-3:2017 women (bust/waist/hip), UK designations as UK retail tables place them (BS 3666:1982 steps)',
    sizes: enWomen(['6', '8', '10', '12', '14', '16', '18', '20', '22'], 0),
  },
  {
    figure: 'female', system: 'US', height: 1.664,
    source: 'ASTM D5585-95 (R2001) Table 1, misses 2-20 (bust/waist/hip)',
    sizes: ASTM_D5585.map(([label, b, w, h]) => ({ label, chest: b * IN, waist: w * IN, hip: h * IN })),
  },
  {
    figure: 'female', system: 'EU', height: 1.68,
    source: 'EN 13402-3:2017 women (bust/waist/hip), continental designations (bust 88 = 38)',
    sizes: enWomen(['34', '36', '38', '40', '42', '44', '46', '48', '50'], 1),
  },
  {
    figure: 'male', system: 'UK', height: 1.78,
    source: 'Chest in inches; waist EN 13402-3:2017 men (drop -12 cm); hip from the figure',
    sizes: menInches(),
  },
  {
    figure: 'male', system: 'US', height: 1.78,
    source: 'Chest in inches (ASTM D6240 chest designation); waist EN 13402-3:2017 men (drop -12 cm); hip from the figure',
    sizes: menInches(),
  },
  {
    figure: 'male', system: 'EU', height: 1.78,
    source: 'EN 13402-3:2017 men (chest/waist, drop -12 cm), size = chest cm / 2; hip from the figure',
    sizes: Array.from({ length: 9 }, (_, i) => ({ label: String(44 + 2 * i), chest: (88 + 4 * i) * CM, waist: (76 + 4 * i) * CM })),
  },
];

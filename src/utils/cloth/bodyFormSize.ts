/**
 * A dress form's standard size: reading a size off the charts (sizeCharts.ts)
 * into the form's measurements, telling which of them were changed since, and
 * the size ranges a pattern is graded across. Shared by the Measurements card,
 * the pattern panel and MCP. Store-free.
 */

import type { BodyFigure, BodyFormMeasurements } from '../../types/cloth';
import { FIGURE_DEFAULTS } from './bodyForm';
import { SIZE_CHARTS, type SizeChart, type SizeRow } from './sizeCharts';

export interface ChartSize { chart: SizeChart; row: SizeRow; index: number; name: string }

const nameOf = (chart: SizeChart, row: SizeRow) => `${chart.system} ${row.label}`;

/** Every size of a figure (or both), smallest first within each chart. */
export function listSizes(figure?: BodyFigure): ChartSize[] {
  return SIZE_CHARTS.filter((c) => !figure || c.figure === figure)
    .flatMap((chart) => chart.sizes.map((row, index) => ({ chart, row, index, name: nameOf(chart, row) })));
}

/** The charts, for a picker: each one's figure, system and size names. */
export function sizeChartsFor(figure: BodyFigure): { system: string; source: string; sizes: string[] }[] {
  return SIZE_CHARTS.filter((c) => c.figure === figure).map((c) => ({ system: c.system, source: c.source, sizes: c.sizes.map((r) => nameOf(c, r)) }));
}

const FEMALE = /^(women'?s?|womens|female|ladies|w)\b\s*/i, MALE = /^(men'?s?|mens|male|m)\b\s*/i;

/**
 * A size by name ('UK 12', 'US 8', 'EU 38', 'US 40'), optionally led by the
 * figure ("women's EU 48", 'men EU 48'). A name both figures' charts have is
 * read on `figure` (the form's), else on the women's chart.
 */
export function findSize(size: string, figure?: BodyFigure): ChartSize | null {
  let s = String(size).trim(), want = figure;
  if (FEMALE.test(s)) { want = 'female'; s = s.replace(FEMALE, ''); } else if (MALE.test(s)) { want = 'male'; s = s.replace(MALE, ''); }
  const m = /^(UK|US|EU)\s*-?\s*(\d+)$/i.exec(s);
  if (!m) return null;
  const sys = m[1].toUpperCase(), label = String(Number(m[2]));
  const hits = listSizes().filter((c) => c.chart.system === sys && c.row.label === label);
  const forced = FEMALE.test(String(size).trim()) || MALE.test(String(size).trim());
  return hits.find((c) => c.chart.figure === want) ?? (forced ? null : hits.find((c) => c.chart.figure === 'female') ?? hits[0] ?? null);
}

/** Every size name, for an error that says what there is. */
export const sizeNamesHint = () => SIZE_CHARTS.map((c) => `${c.figure === 'female' ? 'women' : 'men'} ${c.system} ${c.sizes[0].label}-${c.sizes[c.sizes.length - 1].label}`).join('; ');

/**
 * A size's measurements. The chart gives the height, chest, waist and hip
 * (a waist or hip it leaves out is the figure's proportion of the chest); the
 * rest are graded from the figure's typical form by the usual grade rules,
 * each a share of the change in chest: neck a quarter, shoulder width a
 * quarter (as the across-back grades, 1 cm a 4 cm size), upper arm 30%, arm
 * length 15% over its share of the height (a sleeve grades about 6 mm a
 * size); the underbust keeps the figure's drop from the bust. The heights
 * down the body are left to the usual proportions.
 */
export function sizeMeasurements(c: ChartSize): Pick<BodyFormMeasurements, 'figure' | 'height' | 'chest' | 'underbust' | 'waist' | 'hip' | 'neck' | 'shoulderWidth' | 'armLength' | 'upperArm'> {
  const f = c.chart.figure, D = FIGURE_DEFAULTS[f], { chest } = c.row, d = chest - D.chest, H = c.chart.height;
  const r = (v: number) => +v.toFixed(4);
  return {
    figure: f, height: H, chest: r(chest),
    underbust: r(chest - (D.chest - D.underbust)),
    waist: r(c.row.waist ?? chest * (D.waist / D.chest)),
    hip: r(c.row.hip ?? chest * (D.hip / D.chest)),
    neck: r(D.neck + 0.25 * d),
    shoulderWidth: r(D.shoulderWidth + 0.25 * d),
    armLength: r(D.armLength * (H / D.height) + 0.15 * d),
    upperArm: r(D.upperArm + 0.3 * d),
  };
}

/** The measurements a size sets, and the optional ones it leaves to the proportions (cleared when a size is picked). */
const SIZE_CLEARS = ['inseam', 'rise', 'waistToHip', 'backLength', 'shoulderToBust', 'bustSpan', 'wrist', 'thigh', 'knee', 'calf', 'ankle'] as const;

/**
 * A form patched to a size: the size's measurements, the form's pose and
 * complexion kept, its other optional measurements cleared (the size is the
 * new starting point), then whatever else the patch sets. Unknown size: null.
 */
export function formAtSize(prev: Partial<BodyFormMeasurements> | undefined, patch: Partial<BodyFormMeasurements> & { size: string }): Partial<BodyFormMeasurements> | null {
  const c = findSize(patch.size, patch.figure ?? prev?.figure);
  if (!c) return null;
  const kept: Partial<BodyFormMeasurements> = {};
  for (const k of ['armAngle', 'elbowBend', 'stance', 'kneeBend', 'skinTone'] as const) if (prev?.[k] !== undefined) (kept as Record<string, unknown>)[k] = prev[k];
  const rest: Record<string, unknown> = { ...patch };
  delete rest.size;
  delete rest.figure;
  const out: Record<string, unknown> = { ...kept, ...sizeMeasurements(c), ...rest, size: c.name };
  for (const k of SIZE_CLEARS) if (!(k in rest)) delete out[k];
  return out as Partial<BodyFormMeasurements>;
}

/** The measurements a sized form has changed from its size's, mm off and more. */
export function sizeChanges(m: BodyFormMeasurements): string[] {
  if (!m.size) return [];
  const c = findSize(m.size, m.figure);
  if (!c) return [];
  const s = sizeMeasurements(c) as Record<string, unknown>;
  const changed = Object.keys(s).filter((k) => k !== 'figure' && Math.abs(Number((m as unknown as Record<string, unknown>)[k]) - Number(s[k])) > 0.0005);
  for (const k of SIZE_CLEARS) if (m[k] !== undefined) changed.push(k);
  return changed;
}

/**
 * The sizes a pattern is graded across: a list of names, or a range in one
 * chart ('UK 8-16'). Each read on `figure`. Smallest first, no repeats.
 */
export function gradeSizes(spec: string | string[], figure?: BodyFigure): { sizes: ChartSize[]; error?: string } {
  const out: ChartSize[] = [];
  const add = (c: ChartSize) => { if (!out.some((o) => o.chart === c.chart && o.index === c.index)) out.push(c); };
  for (const part of (Array.isArray(spec) ? spec : [spec]).map((p) => String(p).trim()).filter(Boolean)) {
    const range = /^(.*?\b(?:UK|US|EU))\s*(\d+)\s*(?:-|–|\.\.|to)\s*(?:(?:UK|US|EU)\s*)?(\d+)$/i.exec(part);
    if (range) {
      const a = findSize(`${range[1]} ${range[2]}`, figure), b = findSize(`${range[1]} ${range[3]}`, a?.chart.figure ?? figure);
      if (!a || !b || a.chart !== b.chart) return { sizes: [], error: `'${part}' is not a range in one size chart (${sizeNamesHint()})` };
      const [lo, hi] = a.index <= b.index ? [a.index, b.index] : [b.index, a.index];
      for (let i = lo; i <= hi; i++) add({ chart: a.chart, row: a.chart.sizes[i], index: i, name: nameOf(a.chart, a.chart.sizes[i]) });
      continue;
    }
    const c = findSize(part, figure);
    if (!c) return { sizes: [], error: `'${part}' is not a size (${sizeNamesHint()})` };
    add(c);
  }
  if (new Set(out.map((c) => c.chart.figure)).size > 1) return { sizes: [], error: 'grade across one figure\'s sizes: a women\'s and a men\'s pattern are not one draft' };
  out.sort((a, b) => a.row.chest - b.row.chest || a.index - b.index);
  return { sizes: out };
}

/**
 * The range graded when none is asked for: two sizes either side of the
 * form's size in its chart, or the figure's whole UK chart for a form with
 * no size. The editor's range picker starts here too.
 */
export function defaultGradeRange(m: Pick<BodyFormMeasurements, 'figure' | 'size'>): { from: string; to: string } {
  const c = m.size ? findSize(m.size, m.figure) : null;
  const chart = c?.chart ?? SIZE_CHARTS.find((ch) => ch.figure === m.figure && ch.system === 'UK')!;
  const n = chart.sizes.length, lo = c ? Math.max(0, c.index - 2) : 0, hi = c ? Math.min(n - 1, c.index + 2) : n - 1;
  return { from: nameOf(chart, chart.sizes[lo]), to: nameOf(chart, chart.sizes[hi]) };
}

/** What is wrong with a change's `size`, if anything: a size not on the charts, or a figure given that its size is not. */
export function bodyFormSizeError(patch: unknown, prevFigure?: BodyFigure): string | null {
  if (!patch || typeof patch !== 'object') return null;
  const { size, figure } = patch as { size?: unknown; figure?: BodyFigure };
  if (size === undefined || size === null) return null;
  if (typeof size !== 'string') return 'bodyForm.size is a size name, e.g. a chart and a size';
  const c = findSize(size, figure ?? prevFigure);
  if (!c) return `bodyForm.size '${size}' is not on the size charts (${sizeNamesHint()})`;
  if (figure !== undefined && figure !== c.chart.figure) return `bodyForm.size '${size}' is a ${c.chart.figure} size, not ${figure}`;
  return null;
}

/**
 * A grading request as MCP and the editor give it: true for the default
 * range round the form's size, a range ('UK 8-16') or a list of names.
 * Unset (or false): no grading.
 */
export function gradeRequest(raw: unknown, form: Pick<BodyFormMeasurements, 'figure' | 'size'> | undefined): { sizes: ChartSize[]; error?: string } | null {
  if (raw === undefined || raw === null || raw === false) return null;
  const fig = form?.figure ?? 'female';
  if (raw === true) { const r = defaultGradeRange({ figure: fig, size: form?.size }); return gradeSizes(`${r.from}-${r.to}`, fig); }
  if (typeof raw === 'string' || (Array.isArray(raw) && raw.every((s) => typeof s === 'string'))) {
    const res = gradeSizes(raw as string | string[], fig);
    if (!res.error && res.sizes.length < 2) return { sizes: [], error: 'sizes: grade across two sizes or more' };
    return res;
  }
  return { sizes: [], error: 'sizes is true (two sizes either side of the form\'s), a range in one chart, or a list of size names' };
}

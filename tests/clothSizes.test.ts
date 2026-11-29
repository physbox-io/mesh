import { describe, expect, it } from 'vitest';
import { pointInPolygon } from '../src/utils/polygonOffset';
import { distToLoop } from '../src/utils/cloth/patternGeometry';
import { bodyFormNode, garmentNode } from '../src/utils/cloth/clothNodes';
import { SIZE_CHARTS } from '../src/utils/cloth/sizeCharts';
import { bodyFormSizeError, defaultGradeRange, findSize, gradeSizes, listSizes, sizeChanges, sizeMeasurements } from '../src/utils/cloth/bodyFormSize';
import { mergeBodyForm } from '../src/utils/cloth/bodyFormEdit';
import { BODY_FORM_LIMITS, FIGURE_DEFAULTS } from '../src/utils/cloth/bodyForm';
import { bodyFormFromMcp, bodyFormToMcp } from '../src/utils/cloth/clothUnits';
import { exportGradedPattern, gradeForm } from '../src/utils/cloth/patternGrading';
import { DEFAULT_PATTERN_OPTIONS } from '../src/utils/cloth/patternExport';
import { gradeRequest } from '../src/utils/cloth/bodyFormSize';

describe('size charts', () => {
  it('every size fills sensible measurements, within the source table, inside the form limits', () => {
    for (const c of listSizes()) {
      const m = sizeMeasurements(c);
      const clamped = mergeBodyForm(undefined, { size: `${c.chart.figure === 'female' ? 'women' : 'men'} ${c.name}` });
      expect(clamped.size, c.name).toBe(c.name);
      expect(clamped.figure).toBe(c.chart.figure);
      // To rounding, the chart's own numbers survive the clamp.
      expect(Math.abs(clamped.chest - c.row.chest), c.name).toBeLessThan(0.0005);
      if (c.row.waist) expect(Math.abs(clamped.waist - c.row.waist), c.name).toBeLessThan(0.0005);
      if (c.row.hip) expect(Math.abs(clamped.hip - c.row.hip), c.name).toBeLessThan(0.0005);
      for (const [k, v] of Object.entries(m)) {
        if (k === 'figure') continue;
        const [lo, hi] = BODY_FORM_LIMITS[k as keyof typeof BODY_FORM_LIMITS];
        expect(v as number, `${c.name} ${k}`).toBeGreaterThanOrEqual(lo);
        expect(v as number, `${c.name} ${k}`).toBeLessThanOrEqual(hi);
      }
      expect(m.waist).toBeLessThan(m.chest);
      expect(m.underbust).toBeLessThanOrEqual(m.chest);
      // Nothing the clamp had to move: the size is as charted.
      expect(sizeChanges(clamped), c.name).toEqual([]);
    }
  });

  it('girths grow size on size in every chart, heights stay', () => {
    for (const chart of SIZE_CHARTS) {
      const ms = chart.sizes.map((row, index) => sizeMeasurements({ chart, row, index, name: `${chart.system} ${row.label}` }));
      for (let i = 1; i < ms.length; i++) {
        for (const k of ['chest', 'underbust', 'waist', 'hip', 'neck', 'shoulderWidth', 'upperArm', 'armLength'] as const) {
          expect(ms[i][k], `${chart.figure} ${chart.system} ${k}`).toBeGreaterThan(ms[i - 1][k]);
        }
        expect(ms[i].height).toBe(ms[0].height);
      }
    }
  });

  it('the source tables, to rounding', () => {
    // ASTM D5585-95 misses 12: bust 37.5, waist 29.5, hip 40 in.
    const us12 = sizeMeasurements(findSize('US 12', 'female')!);
    expect(us12.chest).toBeCloseTo(37.5 * 0.0254, 3);
    expect(us12.waist).toBeCloseTo(29.5 * 0.0254, 3);
    expect(us12.hip).toBeCloseTo(40 * 0.0254, 3);
    // EN 13402-3 women bust 88 / waist 72 / hip 96: EU 38 and UK 12.
    for (const s of ['EU 38', 'UK 12']) {
      const m = sizeMeasurements(findSize(s, 'female')!);
      expect([m.chest, m.waist, m.hip]).toEqual([0.88, 0.72, 0.96]);
    }
    // Men: chest 40 in, EN 13402-3 drop of 12 cm.
    const m40 = sizeMeasurements(findSize('UK 40')!);
    expect(m40.figure).toBe('male');
    expect(m40.chest).toBeCloseTo(1.016, 4);
    expect(m40.waist).toBeCloseTo(1.016 - 0.12, 4);
  });

  it('a name both figures have is read on the form\'s figure, or on the one it says', () => {
    expect(findSize('EU 48', 'male')!.chart.figure).toBe('male');
    expect(findSize('EU 48', 'female')!.chart.figure).toBe('female');
    expect(findSize("men's EU 48", 'female')!.chart.figure).toBe('male');
    expect(findSize('uk12')!.name).toBe('UK 12');
    expect(findSize('UK 13')).toBeNull();
    expect(bodyFormSizeError({ size: 'UK 13' })).toMatch(/not on the size charts/);
    expect(bodyFormSizeError({ size: 'UK 12', figure: 'male' })).toMatch(/female size/);
    expect(bodyFormSizeError({ size: 'UK 12' }, 'male')).toBeNull();
  });
});

describe('a form at a size', () => {
  const posed = mergeBodyForm(undefined, { figure: 'female', armAngle: 70, elbowBend: 10, skinTone: 0.4, inseam: 0.8 });

  it('picking a size sets the measurements, keeps the pose and complexion, and is a starting point', () => {
    const m = mergeBodyForm(posed, { size: 'UK 14' });
    expect(m.size).toBe('UK 14');
    expect(m.chest).toBeCloseTo(0.92, 6);
    expect(m.armAngle).toBe(70);
    expect(m.elbowBend).toBe(10);
    expect(m.skinTone).toBe(0.4);
    expect(m.inseam).toBeUndefined();
    // Changed after: the size stays, the change is said.
    const changed = mergeBodyForm(m, { waist: 0.8 });
    expect(changed.size).toBe('UK 14');
    expect(changed.waist).toBe(0.8);
    expect(sizeChanges(changed)).toEqual(['waist']);
    // Given with the size, a measurement is over it.
    expect(mergeBodyForm(posed, { size: 'UK 14', hip: 1.05 }).hip).toBe(1.05);
    // null clears the label, not the measurements.
    const own = mergeBodyForm(changed, { size: null } as never);
    expect(own.size).toBeUndefined();
    expect(own.waist).toBe(0.8);
  });

  it('a men\'s size on a female form makes it male; changing the figure drops the size', () => {
    const m = mergeBodyForm(posed, { size: 'UK 40' });
    expect(m.figure).toBe('male');
    expect(m.chest).toBeCloseTo(1.016, 4);
    const back = mergeBodyForm(m, { figure: 'female' });
    expect(back.size).toBeUndefined();
    expect(back.chest).toBe(FIGURE_DEFAULTS.female.chest);
  });

  it('MCP gives and reads the size as it is, the lengths in mm', () => {
    const fromMcp = bodyFormFromMcp({ size: 'UK 12', waist: 740 });
    expect(fromMcp).toEqual({ size: 'UK 12', waist: 0.74 });
    expect(bodyFormToMcp(mergeBodyForm(undefined, { size: 'UK 12' })).size).toBe('UK 12');
  });
});

describe('grade ranges', () => {
  it('a range in one chart, a list, smallest first', () => {
    expect(gradeSizes('UK 8-16').sizes.map((s) => s.name)).toEqual(['UK 8', 'UK 10', 'UK 12', 'UK 14', 'UK 16']);
    expect(gradeSizes(['UK 16', 'UK 8', 'UK 12']).sizes.map((s) => s.name)).toEqual(['UK 8', 'UK 12', 'UK 16']);
    expect(gradeSizes('EU 44-48', 'male').sizes[0].chart.figure).toBe('male');
    expect(gradeSizes('UK 8-UK 40').error).toBeTruthy();
    expect(gradeSizes(['UK 12', 'UK 40']).error).toMatch(/one figure/);
    expect(defaultGradeRange({ figure: 'female', size: 'UK 12' })).toEqual({ from: 'UK 8', to: 'UK 16' });
    expect(defaultGradeRange({ figure: 'male' })).toEqual({ from: 'UK 34', to: 'UK 50' });
  });
});

describe('a graded t-shirt', () => {
  it('one outline per size, nested piece by piece, notches matching', async () => {
    const form = bodyFormNode('form', 'form', mergeBodyForm(undefined, { size: 'UK 12' }));
    const tee = garmentNode('tee', 'tee', { garment: 'tshirt' }, form);
    const { sizes } = gradeSizes('UK 8-16');
    const res = await exportGradedPattern([tee], [form, tee], sizes, { seamAllowanceMm: 10 });
    if (!res.ok) throw new Error(res.error);
    expect(res.sizes).toEqual(['UK 8', 'UK 10', 'UK 12', 'UK 14', 'UK 16']);
    expect(res.perSize.length).toBe(5);
    for (const f of res.perSize) expect(f.svg).toContain(`Size ${f.size}`);
    expect(res.layout.pieces.length).toBe(3);
    for (const p of res.layout.pieces) {
      expect(p.sizes.map((s) => s.size), p.name).toEqual(res.sizes);
      const notchCount = p.sizes[0].notches.length;
      for (let i = 1; i < p.sizes.length; i++) {
        const small = p.sizes[i - 1], big = p.sizes[i];
        expect(big.notches.length, `${p.name} ${big.size} notches`).toBe(notchCount);
        // Inside it, or on it (a fold every size shares, a hem the sizes share): the cutting lines
        // are the shell's outline, cut on a 25 mm grid, so a line sits within a few mm of where it is.
        const out = small.outlinePts.map((q) => (pointInPolygon(q, big.outlinePts) ? 0 : distToLoop(q, big.outlinePts)));
        expect(Math.max(...out), `${p.name}: ${big.size} round ${small.size}`).toBeLessThan(6);
        // And all but a sliver of the smaller piece's cloth is inside the larger's.
        expect(outsideShare(small.outlinePts, big.outlinePts), `${p.name}: ${big.size} round ${small.size}`).toBeLessThan(0.01);
        // Larger: more area.
        expect(Math.abs(area(big.outlinePts))).toBeGreaterThan(Math.abs(area(small.outlinePts)));
      }
      // Each size labelled on its line.
      expect(p.sizes.every((s) => s.label)).toBe(true);
    }
    for (const s of res.sizes) expect(res.svg).toContain(`data-size="${s}"`);
    // The sheet is drawn, not cut: tracing a size at a time.
    expect(res.svg).not.toContain('data-operation="cut"');
  }, 240_000);
});

describe('editor and MCP grade alike', () => {
  it('the same default range and the same sheet from the same options', async () => {
    const form = bodyFormNode('form', 'form', mergeBodyForm(undefined, { size: 'EU 40' }));
    const skirt = garmentNode('skirt', 'skirt', { garment: 'skirt' }, form);
    const fm = gradeForm([skirt], [form, skirt])!;
    // MCP's sizes: true, and where the editor's picker starts.
    const mcp = gradeRequest(true, fm)!;
    const start = defaultGradeRange(fm);
    expect(mcp.sizes.map((s) => s.name)).toEqual(['EU 36', 'EU 38', 'EU 40', 'EU 42', 'EU 44']);
    expect([mcp.sizes[0].name, mcp.sizes[mcp.sizes.length - 1].name]).toEqual([start.from, start.to]);
    expect(gradeRequest(undefined, fm)).toBeNull();
    expect(gradeRequest(['EU 40'], fm)!.error).toMatch(/two sizes/);
    const two = gradeSizes(['EU 38', 'EU 42'], fm.figure).sizes;
    // The editor passes every option; MCP only those given, the rest defaulting.
    const editor = await exportGradedPattern([skirt], [form, skirt], two, { seamAllowanceMm: DEFAULT_PATTERN_OPTIONS.seamAllowanceMm, hemAllowanceMm: DEFAULT_PATTERN_OPTIONS.hemAllowanceMm, edgeAllowanceMm: {}, fold: DEFAULT_PATTERN_OPTIONS.fold, title: 'skirt' });
    const viaMcp = await exportGradedPattern([skirt], [form, skirt], two, { seamAllowanceMm: DEFAULT_PATTERN_OPTIONS.seamAllowanceMm, title: 'skirt' });
    if (!editor.ok || !viaMcp.ok) throw new Error('grading failed');
    expect(viaMcp.svg).toBe(editor.svg);
    expect(viaMcp.perSize.map((f) => f.svg)).toEqual(editor.perSize.map((f) => f.svg));
  }, 240_000);
});

function area(pts: { x: number; y: number }[]) {
  let a = 0;
  for (let i = 0; i < pts.length; i++) { const p = pts[i], q = pts[(i + 1) % pts.length]; a += p.x * q.y - q.x * p.y; }
  return a / 2;
}

/** The share of `a`'s area outside `b`, sampled every 3 mm. */
function outsideShare(a: { x: number; y: number }[], b: { x: number; y: number }[]) {
  const xs = a.map((q) => q.x), ys = a.map((q) => q.y);
  let n = 0, out = 0;
  for (let x = Math.min(...xs); x <= Math.max(...xs); x += 3) for (let y = Math.min(...ys); y <= Math.max(...ys); y += 3) {
    if (!pointInPolygon({ x, y }, a)) continue;
    n++;
    if (!pointInPolygon({ x, y }, b)) out++;
  }
  return out / n;
}

import { describe, expect, it } from 'vitest';
import { castMaterialWarnings } from '../src/utils/castMaterials';
import { linerPair } from '../src/utils/linerMaterials';
import { planPeakVents, type PourSpans } from '../src/utils/moldGating';
import { insertClearanceFor, INSERT_CLEARANCE_MM, linerSteps } from '../src/utils/moldLiner';
import { patternSteps } from '../src/components/cast/patternSteps';
import { analyseDfm } from '../src/utils/dfm';
import { generateCastPattern, DEFAULT_CAST_OPTIONS } from '../src/utils/castPatternExporter';
import type { SceneGraph } from '../src/types/scene';

describe('casting dogfooding regression fixes', () => {
  it('warns about cure inhibition for platinum silicone and condensation/degassing for tin silicone', () => {
    const plat = castMaterialWarnings('platinum', 50, { pla: true });
    expect(plat.some((w) => /cure inhibition/i.test(w))).toBe(true);
    const tin = castMaterialWarnings('tin', 50, { pla: true });
    expect(tin.some((w) => /condensation|alcohol|platinum/i.test(w))).toBe(true);
  });

  it('uses clean mid-sentence solvent string for pla_pvb', () => {
    const pvb = linerPair('pla_pvb');
    expect(pvb.solvent).toBe('isopropyl alcohol (IPA, 99%)');
    expect(pvb.dissolveTip).toMatch(/ventilated/i);
  });

  it('spatially deduplicates closely clustered peak vents in planPeakVents', () => {
    const cols = 20, rows = 20;
    const grid = { cols, rows, stepX: 0.7, stepY: 0.7, halfW: 7, halfD: 7 };
    const spans: PourSpans = Array.from({ length: cols * rows }, () => [0, 2]);
    // Create 3 tiny spikes 0.7 mm apart in XY (adjacent cells) + 1 distant spike
    const setH = (c: number, r: number, h: number) => { spans[r * cols + c] = [0, h]; };
    setH(4, 4, 8);
    setH(5, 4, 7.5);
    setH(4, 5, 7.2);
    setH(15, 15, 7.8);

    const peaks = planPeakVents(spans, grid, 0.5, 24, 1, 4);
    expect(peaks.length).toBe(2);
    const dist = Math.hypot(peaks[0].x - peaks[1].x, peaks[0].y - peaks[1].y);
    expect(dist).toBeGreaterThanOrEqual(4);
  });

  it('scales insertClearanceFor with pinToleranceMm and adapts linerSteps copy', () => {
    expect(insertClearanceFor(undefined)).toBe(INSERT_CLEARANCE_MM);
    expect(insertClearanceFor(0.4)).toBe(0.4);

    const plasterSteps = linerSteps({
      pair: linerPair('abs_hips'),
      construction: 'combined',
      clamshell: true,
      sealed: true,
      castLabel: 'plaster',
      clampG: 400,
      dissolveHours: 12,
      thickestMm: 6,
      hasSprue: true,
      hasVents: false,
    });
    expect(plasterSteps.join(' ')).not.toMatch(/\bresin\b/i);
    expect(plasterSteps.join(' ')).not.toMatch(/every vent/i);

    const openSteps = linerSteps({
      pair: linerPair('pla_pva'),
      construction: 'combined',
      clamshell: false,
      sealed: false,
      castLabel: 'platinum-cure silicone',
      clampG: 0,
      dissolveHours: 10,
      thickestMm: 5,
      hasSprue: false,
      hasVents: false,
    });
    expect(openSteps.join(' ')).not.toMatch(/into the funnel/i);
    expect(openSteps.join(' ')).toMatch(/open cavity/i);
  });

  it('catches severe overhangs on flanged/mushroom knobs in cast DFM and gives metal-specific advice', () => {
    // Mushroom knob in metres: 34 mm base (z=0..8 mm), 24 mm neck (z=8..22 mm), 56 mm head (z=22..46 mm)
    const knobScene: SceneGraph = {
      name: 'Knob',
      nodes: [
        {
          id: 'knob',
          name: 'Knob',
          pos: [0, 0, 0],
          geoms: [
            { name: 'base', type: 'cylinder', size: [0.017, 0.004], pos: [0, 0, 0.004] },
            { name: 'neck', type: 'cylinder', size: [0.012, 0.007], pos: [0, 0, 0.015] },
            { name: 'head', type: 'cylinder', size: [0.028, 0.012], pos: [0, 0, 0.034] },
          ],
        },
      ],
    };
    const epoxyReport = analyseDfm(knobScene, 'cast', {
      asPlaced: true,
      castMaterial: 'epoxy',
    });
    expect(epoxyReport.findings.some((f) => f.id === 'cast_undercut')).toBe(true);

    const metalReport = analyseDfm(knobScene, 'cast', {
      asPlaced: true,
      castMaterial: 'aluminium',
    });
    const undercut = metalReport.findings.find((f) => f.id === 'cast_undercut');
    expect(undercut?.fix).toMatch(/Lost PLA/i);
    expect(undercut?.fix).not.toMatch(/Silicone Pour Box/i);
  });

  it('includes draft expansion in patternSizeMm and reports Lost PLA sprueHeightMm', () => {
    const scene: SceneGraph = {
      name: 'Block',
      nodes: [
        {
          id: 'block',
          name: 'Block',
          pos: [0, 0, 0.02],
          geoms: [{ name: 'g', type: 'box', size: [0.02, 0.02, 0.02], pos: [0, 0, 0] }],
        },
      ],
    };
    const sand0 = generateCastPattern(scene, { ...DEFAULT_CAST_OPTIONS, method: 'sand', metalId: 'aluminium', draftDeg: 0, addGating: false });
    const sand3 = generateCastPattern(scene, { ...DEFAULT_CAST_OPTIONS, method: 'sand', metalId: 'aluminium', draftDeg: 3, addGating: false });
    expect(sand0.success && sand3.success).toBe(true);
    if (sand0.success && sand3.success) {
      expect(sand3.summary.patternSizeMm.x).toBeGreaterThan(sand0.summary.patternSizeMm.x + 1.5);
    }

    const lostPla = generateCastPattern(scene, { ...DEFAULT_CAST_OPTIONS, method: 'lost-pla', metalId: 'bronze', addGating: true });
    expect(lostPla.success).toBe(true);
    if (lostPla.success) {
      expect(lostPla.summary.sprueHeightMm).toBeGreaterThan(10);
    }
  });

  it('distinguishes pattern-only draft from baked Prepare for Casting in patternSteps', () => {
    const summary = {
      method: 'sand' as const,
      methodLabel: 'Sand',
      metalLabel: 'Aluminium',
      shrinkPercent: 1.3,
      patternSizeMm: { x: 40, y: 40, z: 40 },
      partSizeMm: { x: 39, y: 39, z: 39 },
      partVolumeMm3: 60000,
      castWeightG: 162,
      pourWeightG: 200,
      gatingVolumeMm3: 10000,
      sprueDiaMm: 10,
      sprueHeightMm: 50,
      copeDragHeightMm: 100,
      riserDiaMm: 16,
      gateAtMm: { x: 0, y: 0 },
      ventsMm: [],
      unventedPockets: 0,
      partingFromBaseMm: 0,
      partingWorldZ: 0,
      draftDeg: 2,
      edgesMm: null,
      pourC: 720,
      undrawablePercent: 0,
      flaskDiaMm: 0,
      flaskHeightMm: 0,
      investmentPowderG: 0,
      investmentWaterG: 0,
      patternPlasticG: 0,
    };
    const unbaked = patternSteps(summary, true, false, false);
    expect(unbaked[0]).toMatch(/Pattern tapered with 2° draft \(model unchanged\)/);
    const baked = patternSteps(summary, true, false, true);
    expect(baked[0]).toMatch(/Prepared for casting with 2° draft/);
  });
});

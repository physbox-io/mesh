import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { bodyFormNode, garmentNode } from '../src/utils/cloth/clothNodes';
import { clothModel } from '../src/utils/cloth/clothModel';
import { garmentShell } from '../src/utils/cloth/garmentShell';
import { flattenPanel } from '../src/utils/cloth/garmentFlatten';
import { fullSides, panelEdgeEase } from '../src/utils/cloth/garmentFullness';
import { garmentSettings } from '../src/utils/cloth/garments';
import { bodyLandmarks } from '../src/utils/cloth/bodyForm';
import type { GarmentDraft } from '../src/types/cloth';
import { clothCrossings } from './clothIntersections';

function crossingsAtStart(d: GarmentDraft, figure: 'female' | 'male' = 'female') {
  const form = bodyFormNode('form', 'form', { figure });
  const g = garmentNode('g', 'g', d, form);
  const m = clothModel(g, new THREE.Matrix4(), [form, g]);
  const piece: string[] = [];
  for (const gr of m.groups) for (const p of gr.particles) piece[p] = gr.name;
  return clothCrossings(m.x0, m.tris, m.stitches, (i) => piece[i] ?? '');
}

describe('Section 4 cloth fixes', () => {
  it('1. full-circumference knife, box, and inverted pleats start with 0 crossings', () => {
    const form = bodyFormNode('form', 'form', { figure: 'female' });
    const L = bodyLandmarks(form.bodyForm!);
    const yoke = { name: 'yoke', point: [0, 0, L.waistZ - 0.07], normal: [0, 0, 1] };
    const cases: [string, GarmentDraft][] = [
      ['skirt yoke knife 2.5x c6', { garment: 'skirt', length: 0.55, flare: 1.3, seams: [yoke], fullness: [{ along: 'yoke', kind: 'knife', ratio: 2.5, count: 6, stitched: 0.1 }] }],
      ['skirt yoke knife 2.5x c16', { garment: 'skirt', length: 0.55, flare: 1.3, seams: [yoke], fullness: [{ along: 'yoke', kind: 'knife', ratio: 2.5, count: 16, stitched: 0.1 }] }],
      ['skirt yoke knife 3x c20', { garment: 'skirt', length: 0.55, flare: 1.3, seams: [yoke], fullness: [{ along: 'yoke', kind: 'knife', ratio: 3.0, count: 20, stitched: 0.1 }] }],
      ['skirt yoke box 2.5x c6', { garment: 'skirt', length: 0.55, flare: 1.3, seams: [yoke], fullness: [{ along: 'yoke', kind: 'box', ratio: 2.5, count: 6, stitched: 0.1 }] }],
      ['skirt yoke inverted 2.5x c6', { garment: 'skirt', length: 0.55, flare: 1.3, seams: [yoke], fullness: [{ along: 'yoke', kind: 'inverted', ratio: 2.5, count: 6, stitched: 0.1 }] }],
      ['skirt waist knife 2.5x c8', { garment: 'skirt', length: 0.55, flare: 1.3, fullness: [{ along: 'waist', kind: 'knife', ratio: 2.5, count: 8 }] }],
    ];
    for (const [label, d] of cases) {
      const xings = crossingsAtStart(d, 'female');
      expect(xings.length, label).toBe(0);
    }
  }, 120_000);

  it('2. default one-piece collars flatten below 5% strain95 (down from 11-13%)', () => {
    const cases: [string, 'female' | 'male', GarmentDraft][] = [
      ['tshirt default collar F', 'female', { garment: 'tshirt', material: 'woven', collar: {} }],
      ['tshirt default collar M', 'male', { garment: 'tshirt', material: 'woven', collar: {} }],
      ['jacket default collar M', 'male', { garment: 'jacket', collar: {} }],
      ['jacket default collar F', 'female', { garment: 'jacket', collar: {} }],
      ['jacket lapels+collar M', 'male', { garment: 'jacket', lapels: {}, collar: {} }],
      ['dress default collar F', 'female', { garment: 'dress', material: 'woven', collar: {} }],
      ['tshirt separateStand M', 'male', { garment: 'tshirt', material: 'woven', collar: { separateStand: true } }],
    ];
    for (const [label, fig, d] of cases) {
      const form = bodyFormNode('form', 'form', { figure: fig });
      const g = garmentNode('g', 'g', d, form);
      const m = clothModel(g, new THREE.Matrix4(), [form, g]);
      const cols = m.groups.filter((gr) => /collar/.test(gr.name));
      expect(cols.length, label).toBeGreaterThan(0);
      for (const c of cols) {
        expect(c.flat!.strain95, `${label} ${c.name}`).toBeLessThan(0.05);
      }
    }
  }, 120_000);

  it('3. knit plain fronts flatten closer to their Gaussian curvature floor (down from 7.24% to ~6.5%) and fitted/male fronts well under 5%', () => {
    const check = (fig: 'female' | 'male', d: GarmentDraft) => {
      const form = bodyFormNode('form', 'form', { figure: fig });
      const g = garmentNode('g', 'g', d, form);
      const shell = garmentShell(g.cloth!.garment!, form.bodyForm!);
      const settings = garmentSettings(g.cloth!.garment!);
      const sides = fullSides(shell, settings.fullness, settings.material);
      const out = new Map<string, { strain95: number; maxStrain: number }>();
      for (const [k, p] of shell.panels.entries()) {
        const f = flattenPanel(p.name, shell.cut ?? shell.points, shell.tris, p.tris, shell.seams.map((s) => s.path), 15, undefined, panelEdgeEase(shell, sides, k));
        out.set(p.name, { strain95: f.strain95, maxStrain: f.maxStrain });
      }
      return out;
    };
    const teeF = check('female', { garment: 'tshirt' });
    // Undarted female bust has an intrinsic Gaussian-curvature floor ~6.5%;
    // IRLS ARAP lowers strain95 from 7.24% -> ~6.51% and maxStrain from 24.4% -> ~16%.
    expect(teeF.get('front')!.strain95).toBeLessThan(0.067);
    expect(teeF.get('front')!.maxStrain).toBeLessThan(0.18);
    expect(teeF.get('sleeveL')!.strain95).toBeLessThan(0.05);

    const fittedF = check('female', { garment: 'tshirt', fitted: true });
    expect(fittedF.get('front')!.strain95).toBeLessThan(0.036);
    expect(fittedF.get('sleeveL')!.strain95).toBeLessThan(0.05);

    const dressF = check('female', { garment: 'dress' });
    expect(dressF.get('front')!.strain95).toBeLessThan(0.04);

    const teeM = check('male', { garment: 'tshirt' });
    expect(teeM.get('front')!.strain95).toBeLessThan(0.03);
  }, 120_000);

  it('4. sleeve seam-adjacent rows no longer spike on armhole/underarm seams', () => {
    const cases: [string, 'female' | 'male', GarmentDraft, number, number][] = [
      ['tshirt jersey F', 'female', { garment: 'tshirt' }, 0.05, 0.08],
      ['tshirt woven F', 'female', { garment: 'tshirt', material: 'woven' }, 0.03, 0.085],
      ['jacket woven M', 'male', { garment: 'jacket' }, 0.045, 0.09],
      ['dress long sleeve F', 'female', { garment: 'dress', material: 'woven', sleeve: 0.55 }, 0.045, 0.16],
    ];
    for (const [label, fig, d, maxStrain95, maxSeamEdge] of cases) {
      const form = bodyFormNode('form', 'form', { figure: fig });
      const g = garmentNode('g', 'g', d, form);
      const shell = garmentShell(g.cloth!.garment!, form.bodyForm!);
      const settings = garmentSettings(g.cloth!.garment!);
      const sides = fullSides(shell, settings.fullness, settings.material);
      const P = shell.cut ?? shell.points;
      const seamPts = new Set<number>();
      for (const sm of shell.seams) for (const idx of sm.path) seamPts.add(idx);
      const k = shell.panels.findIndex((p) => p.name === 'sleeveL');
      const p = shell.panels[k];
      const flat = flattenPanel(p.name, P, shell.tris, p.tris, shell.seams.map((s) => s.path), 15, undefined, panelEdgeEase(shell, sides, k));
      expect(flat.strain95, `${label} strain95`).toBeLessThan(maxStrain95);
      let worstSeam = 0;
      for (let t = 0; t < flat.tris.length; t += 3) {
        for (let e = 0; e < 3; e++) {
          const a = flat.tris[t + e], b = flat.tris[t + (e + 1) % 3];
          if (!(seamPts.has(flat.points[a]) && seamPts.has(flat.points[b]))) continue;
          const pa = P[flat.points[a]], pb = P[flat.points[b]];
          const l3 = Math.hypot(pa[0] - pb[0], pa[1] - pb[1], pa[2] - pb[2]);
          const l2 = Math.hypot(flat.uv[a][0] - flat.uv[b][0], flat.uv[a][1] - flat.uv[b][1]);
          if (l3 > 1e-9) worstSeam = Math.max(worstSeam, Math.abs(l2 / l3 - 1));
        }
      }
      expect(worstSeam, `${label} worst on-seam edge`).toBeLessThan(maxSeamEdge);
    }
  }, 120_000);
});

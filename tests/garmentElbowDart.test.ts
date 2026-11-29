import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { clampBodyForm } from '../src/utils/cloth/bodyForm';
import { garmentShell } from '../src/utils/cloth/garmentShell';
import { flattenPanel } from '../src/utils/cloth/garmentFlatten';
import { fullSides, panelEdgeEase } from '../src/utils/cloth/garmentFullness';
import { garmentSettings } from '../src/utils/cloth/garments';
import { bodyFormNode, garmentNode } from '../src/utils/cloth/clothNodes';
import { clothModel } from '../src/utils/cloth/clothModel';
import { patternSvg } from '../src/utils/cloth/patternSvg';
import type { BodyFormMeasurements, GarmentDraft } from '../src/types/cloth';

/** A sleeve's piece flattened as the model does, with its elbow ease, and without either ease or darts. */
function sleeve(draft: GarmentDraft, pose: Partial<BodyFormMeasurements>) {
  const shell = garmentShell(draft, clampBodyForm(pose)), bare = garmentShell({ ...draft, darts: false }, clampBodyForm(pose));
  const flat = (sh: typeof shell, eased: boolean) => {
    const st = garmentSettings(draft), sides = fullSides(sh, st.fullness, st.material), k = sh.panels.findIndex((p) => p.name === 'sleeveL'), p = sh.panels[k];
    return flattenPanel(p.name, sh.cut ?? sh.points, sh.tris, p.tris, sh.seams.map((s) => s.path), 15, p.upAxis, panelEdgeEase(sh, sides, k), eased ? sh.lengthen : undefined);
  };
  return { shell, eased: flat(shell, true), bare: flat(bare, false) };
}

// A sleeve over the elbow is cut longer at the back (elbow ease), straight
// across the piece, eased into its underarm seam as far as the fabric eases,
// the rest taken up by a dart from that seam to the elbow's point: where the
// fabric does not give. Measured (jacket, woven): strain95 4.5% at 80
// degrees and 5.4% at 15 with both, against 3.9% and 4.7% with neither; with
// the ease and no dart it was 7.6-7.8%.
describe('elbow ease and its dart', () => {
  it('a woven or leather sleeve gets its dart and lies flat; a knit gives, and is cut as it was', () => {
    for (const material of ['woven', 'leather'] as const) {
      for (const elbowBend of [15, 80]) {
        const { shell, eased, bare } = sleeve({ garment: 'jacket', material, trims: [] } as GarmentDraft, { elbowBend });
        expect(shell.seams.some((s) => s.name === 'elbowDartL') && shell.seams.some((s) => s.name === 'elbowDartR'), material).toBe(true);
        expect(shell.lengthen, material).toBeDefined();
        expect(eased.strain95, `${material} at ${elbowBend}`).toBeLessThan(Math.max(0.055, bare.strain95 + 0.012));
      }
    }
    const knit = garmentShell({ garment: 'tshirt', sleeve: 0.6, cuff: 0.25 } as GarmentDraft, clampBodyForm({}));
    expect(knit.seams.some((s) => /^elbowDart/.test(s.name))).toBe(false);
    expect(knit.lengthen).toBeUndefined();
    // The draft's own darts off: none of the plan's either.
    const off = garmentShell({ garment: 'jacket', trims: [], darts: false } as GarmentDraft, clampBodyForm({}));
    // In two pieces, no dart: the hind-arm seam takes the elbow's shaping up.
    const two = garmentShell({ garment: 'jacket', trims: [], sleevePieces: 2 } as GarmentDraft, clampBodyForm({}));
    expect(two.seams.some((s) => /^elbowDart/.test(s.name))).toBe(false);
    expect(two.seams.some((s) => s.name === 'hindArmL')).toBe(true);
    expect(off.seams.some((s) => /^elbowDart/.test(s.name))).toBe(false);
  }, 400000);

  it('is in the sewing pattern as a dart: its legs stitched, its point marked, never cut out', () => {
    const form = bodyFormNode('form', 'form', {});
    const g = garmentNode('g', 'jacket', { garment: 'jacket', trims: [] }, form);
    const m = clothModel(g, new THREE.Matrix4(), [form, g]);
    const sleeves = m.groups.filter((gr) => /sleeve/.test(gr.name));
    const svg = patternSvg(sleeves.map((gr) => ({ name: gr.name, ...gr.flat! })));
    // Each piece's cutting line one closed path: the dart's wedge bridged, not cut into.
    for (const l of svg.split('\n').filter((x) => x.includes('data-operation="cut"'))) expect((l.match(/ Z/g) ?? []).length).toBe(1);
    // Its point (and the cap's) marked on each sleeve.
    expect(svg.split('dart point: mark through').length - 1).toBeGreaterThanOrEqual(2 * sleeves.length);
  }, 400000);
});

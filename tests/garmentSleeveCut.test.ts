// How a sleeve joins the body, as data on the draft (`sleeveCut`, per side
// `sleeveCutL`/`sleeveCutR`): set in (an armhole seam round the arm's root),
// raglan (a seam from the neckline down to under the arm, the sleeve's top
// making the shoulder) or cut on (in one with the bodice, no armhole seam; a
// kimono, as deep under the arm as `armhole` says a dolman). Built by the same
// plan, shell, flattening and sewing as every garment: modelled clear of
// itself, its pieces flat, notched across their seams, and draped.
//
// Measured flat (strain95, male / female): a jersey raglan t-shirt's sleeves
// 6.0 / 4.8%, its front 2.4 / 6.7%; a woven raglan's sleeves 2.9 / 2.4% (with
// the cap dart, run on up its shoulder to the neckline); a jersey kimono's
// front and back 4.9 / 7.4%. A woven cut on lies at 4.5-7.4%, past a woven's
// 5%: the underarm is a saddle no flat piece can be, and a gusset cut round it
// (as a piece, or two halves at the side seam) only moved the strain into the
// gusset (6-10%). So the kimono here is a knit, as kimono tees are.

import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { bodyFormNode, garmentNode } from '../src/utils/cloth/clothNodes';
import { clothModel } from '../src/utils/cloth/clothModel';
import { CLOTH_MATERIALS } from '../src/utils/cloth/clothMesh';
import { CLOTH_THICKNESS } from '../src/utils/cloth/xpbd';
import { clothSpecProblems } from '../src/utils/cloth/clothValidate';
import { garmentSettings, sleeveCut } from '../src/utils/cloth/garments';
import { resolvedGarmentDraft } from '../src/utils/cloth/garmentReadBack';
import { changeGarmentKind } from '../src/utils/cloth/garmentKindChange';
import { layoutPattern, type PatternPiece } from '../src/utils/cloth/patternSvg';
import { edgeRuns, placeNotches } from '../src/utils/cloth/patternNotches';
import { patternLayoutOptions } from '../src/utils/cloth/patternExport';
import type { GarmentDraft } from '../src/types/cloth';
import { clothCrossings } from './clothIntersections';
import { clothRun, percentile } from './clothSimHarness';

const raglan: GarmentDraft = { garment: 'tshirt', sleeveCut: 'raglan' };
const kimono: GarmentDraft = { garment: 'tshirt', sleeveCut: 'cutOn' };

function modelled(d: GarmentDraft, figure: 'male' | 'female' = 'male') {
  const form = bodyFormNode('form', 'form', { figure });
  const g = garmentNode('g', 'g', d, form);
  const m = clothModel(g, new THREE.Matrix4(), [form, g]);
  const owner: string[] = [];
  for (const gr of m.groups) for (const p of gr.particles) owner[p] = gr.name;
  const pieces: PatternPiece[] = m.groups.filter((gr) => gr.flat).map((gr) => ({ name: gr.name.split('__')[1], ...gr.flat!, garment: 'g', fabric: gr.material }));
  return { form, g, m, pieces, crossings: clothCrossings(m.x0, m.tris, m.stitches, (i) => owner[i] ?? '').length };
}
const lines = (p: PatternPiece) => new Set((p.edges ?? []).map((e) => e.line));
const flatBound = (d: GarmentDraft) => Math.max(0.05, Math.min(CLOTH_MATERIALS[garmentSettings(d).material].give, 0.08));

describe('a sleeve set in, raglan or cut on', () => {
  it('is set in unless asked, cut on where the armhole is cut deep; checked at the door, read back, kept through a change of kind', () => {
    expect(sleeveCut({ garment: 'tshirt' }, 'armL')).toBe('setIn');
    expect(sleeveCut({ garment: 'gown' }, 'armR')).toBe('cutOn');
    expect(sleeveCut({ garment: 'gown', sleeveCut: 'raglan' }, 'armR')).toBe('raglan');
    expect(sleeveCut({ garment: 'tshirt', sleeveCut: 'raglan', sleeveCutL: 'cutOn' }, 'armL')).toBe('cutOn');
    expect(sleeveCut({ garment: 'tshirt', sleeveCut: 'raglan', sleeveCutL: 'cutOn' }, 'armR')).toBe('raglan');
    expect(clothSpecProblems({ garment: { garment: 'tshirt', sleeveCut: 'batwing' as never } }).join(' ')).toMatch(/sleeveCut.*setIn, raglan, cutOn/);
    expect(clothSpecProblems({ garment: { garment: 'tshirt', sleeveCutR: 'kimono' as never } }).join(' ')).toMatch(/sleeveCutR/);
    expect(clothSpecProblems({ garment: { garment: 'tshirt', sleeveCut: 'raglan', sleeveCutL: 'cutOn' } })).toEqual([]);
    expect(resolvedGarmentDraft({ garment: 'tshirt' }).sleeveCut).toBe('setIn');
    expect(resolvedGarmentDraft({ garment: 'gown' }).sleeveCut).toBe('cutOn');
    expect(resolvedGarmentDraft({ garment: 'gown' }).sleevePieces).toBeUndefined();
    const mixed = resolvedGarmentDraft({ garment: 'tshirt', sleeveCutL: 'raglan', sleeveCutR: 'cutOn' });
    expect([mixed.sleeveCutL, mixed.sleeveCutR, mixed.sleevePieces]).toEqual(['raglan', 'cutOn', undefined]);
    expect(resolvedGarmentDraft({ garment: 'skirt' }).sleeveCut).toBeUndefined();
    expect(changeGarmentKind({ garment: 'tshirt', sleeveCut: 'raglan', sleeveCutR: 'cutOn' }, 'dress').draft).toMatchObject({ sleeveCut: 'raglan', sleeveCutR: 'cutOn' });
    expect(changeGarmentKind({ garment: 'tshirt', sleeveCut: 'raglan' }, 'skirt').dropped.join(' ')).toMatch(/sleeveCut/);
  });

  it('raglan: the sleeve reaches the neckline, no armhole round the shoulder; flat, notched, modelled clear of itself', () => {
    for (const figure of ['male', 'female'] as const) for (const d of [raglan, { ...raglan, material: 'woven' } as GarmentDraft]) {
      const at = `${figure} ${garmentSettings(d).material}`;
      const { pieces, crossings } = modelled(d, figure);
      expect(crossings, at).toBe(0);
      expect(pieces.map((p) => p.name).sort(), at).toEqual(['back', 'front', 'sleeveL', 'sleeveR']);
      for (const p of pieces) expect(p.strain95, `${at} ${p.name}`).toBeLessThan(flatBound(d));
      const sleeve = pieces.find((p) => p.name === 'sleeveL')!, front = pieces.find((p) => p.name === 'front')!, back = pieces.find((p) => p.name === 'back')!;
      // Its top is part of the neckline, between the front's and the back's.
      for (const p of [sleeve, front, back]) expect(lines(p).has('neckline'), `${at} ${p.name}`).toBe(true);
      expect(lines(sleeve).has('armholeL') && lines(front).has('armholeL') && lines(back).has('armholeL'), at).toBe(true);
      // The underarm seam stops at the arm's root, its two sides and no more (it ran on round the shoulder, a slit in the neckline).
      expect(edgeRuns(sleeve).filter((r) => r.edge.line === 'underarmL').length, at).toBe(2);
      // Notched alike either side of the raglan seam.
      const notches = placeNotches(pieces, pieces.map(() => new Set()));
      const on = (p: PatternPiece) => notches[pieces.indexOf(p)].filter((n) => p.edges![n.k]?.line === 'armholeL').length;
      expect(on(sleeve), at).toBeGreaterThan(0);
      expect(on(front) + on(back), at).toBe(on(sleeve));
    }
    // A set-in sleeve too: its armhole met the side seam a few millimetres off its underarm, and that sliver took a notch of its own.
    const set = modelled({ garment: 'tshirt' }).pieces, notches = placeNotches(set, set.map(() => new Set()));
    const count = (n: string) => { const i = set.findIndex((p) => p.name === n); return notches[i].filter((x) => set[i].edges![x.k]?.line === 'armholeL').length; };
    expect(count('sleeveL')).toBe(count('front') + count('back'));
  }, 600_000);

  it('cut on: the bodice and its sleeves in one piece each side, front and back, no armhole; deep under the arm a dolman', () => {
    for (const figure of ['male', 'female'] as const) for (const d of [kimono, { ...kimono, sleeve: 0.55, armhole: 0.15 } as GarmentDraft]) {
      const at = `${figure} ${garmentSettings(d).sleeve}`;
      const { pieces, crossings } = modelled(d, figure);
      expect(crossings, at).toBe(0);
      expect(pieces.map((p) => p.name).sort(), at).toEqual(['back', 'front']);
      for (const p of pieces) {
        expect(p.strain95, `${at} ${p.name}`).toBeLessThan(flatBound(d));
        expect([...lines(p)].sort(), `${at} ${p.name}`).toEqual(['cuffL', 'cuffR', 'hem', 'neckline', 'side']);
      }
    }
  }, 600_000);

  it('each side its own: a raglan left sleeve and a cut-on right, one sleeve piece', () => {
    const { pieces, crossings } = modelled({ garment: 'tshirt', sleeveCutL: 'raglan', sleeveCutR: 'cutOn' });
    expect(crossings).toBe(0);
    expect(pieces.map((p) => p.name).sort()).toEqual(['back', 'front', 'sleeveL']);
    for (const p of pieces) expect(p.strain95, p.name).toBeLessThan(0.08);
    const front = pieces.find((p) => p.name === 'front')!;
    expect(lines(front).has('armholeL') && lines(front).has('cuffR') && !lines(front).has('armholeR')).toBe(true);
  }, 300_000);

  it('in the sewing pattern: a raglan sleeve cut 2, a kimono bodice cut on the fold, sleeves and all', () => {
    const r = layoutPattern(modelled(raglan).pieces, { ...patternLayoutOptions(), fold: true });
    const sleeve = r.pieces.find((q) => q.names.includes('sleeveL'))!;
    expect(sleeve.names.sort()).toEqual(['sleeveL', 'sleeveR']);
    expect(sleeve.cut).toMatch(/Cut 2/);
    expect(sleeve.seamLabels.some((l) => /sews to (front|back)/.test(l.text))).toBe(true);
    const k = layoutPattern(modelled(kimono).pieces, { ...patternLayoutOptions(), fold: true });
    expect(k.pieces.map((q) => q.names.join('+')).sort()).toEqual(['back', 'front']);
    for (const q of k.pieces) expect(q.cut, q.names[0]).toMatch(/fold/i);
  }, 300_000);

  // Held to garmentsDrape's bounds.
  it('drapes: a raglan and a kimono t-shirt come to rest on the form, clear of it and of themselves, holding their cut', async () => {
    for (const d of [raglan, kimono]) {
      const form = bodyFormNode('form', 'form', {});
      const g = garmentNode('g', 'g', d, form);
      const r = await clothRun([form, g]);
      r.run(2.5);
      const at = d.sleeveCut!;
      expect(r.speedOver(0.5), at).toBeLessThan(0.005);
      expect(r.clearance(), at).toBeGreaterThan(CLOTH_THICKNESS - 0.001);
      expect(r.crossings().length, at).toBe(0);
      const s = r.strains();
      expect(percentile(s, 0.95), at).toBeLessThan(0.03);
      expect(percentile(s, 0.99), at).toBeLessThan(0.08);
    }
  }, 900_000);
});

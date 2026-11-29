// Pieces fused to interfacing: the composite's numbers, what a kind fuses by
// default, and the pattern cutting them in interfacing too.

import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { CLOTH_MATERIALS, clothBendRigidity } from '../src/utils/cloth/clothMesh';
import { fused, INTERFACINGS } from '../src/utils/cloth/clothFabricData';
import { bodyFormNode, garmentNode } from '../src/utils/cloth/clothNodes';
import { clothModel } from '../src/utils/cloth/clothModel';
import { clothSpecProblems } from '../src/utils/cloth/clothValidate';
import { clothFromMcp } from '../src/utils/cloth/clothUnits';
import { fabricLayouts, patternLayoutOptions, piecesFromModel } from '../src/utils/cloth/patternExport';
import { patternSvg } from '../src/utils/cloth/patternSvg';
import type { GarmentDraft } from '../src/types/cloth';

const form = bodyFormNode('form', 'form', { figure: 'male' });
const model = (d: Partial<GarmentDraft>) => { const g = garmentNode('j', 'j', { garment: 'jacket', trims: [], ...d } as GarmentDraft, form); return clothModel(g, new THREE.Matrix4(), [form, g]); };
const fusedNames = (m: ReturnType<typeof clothModel>) => m.groups.filter((g) => g.interfacing).map((g) => g.name.split('__')[1]).sort();

describe('interfacing', () => {
  it('fuses a fabric into a firmer, heavier composite that no longer gives', () => {
    const w = CLOTH_MATERIALS.woolSuiting, f = fused(w, 'woven');
    expect(clothBendRigidity(f) / clothBendRigidity(w)).toBeCloseTo(INTERFACINGS.woven.bendScale, 6);
    expect(f.arealDensity).toBeCloseTo(w.arealDensity + 0.045, 9);
    expect(f.young * f.thickness).toBeCloseTo(w.young * w.thickness + 3000, 3);
    expect(f.give).toBe(0.01);
    expect(clothBendRigidity(fused(w, 'knit')) / clothBendRigidity(w)).toBeCloseTo(INTERFACINGS.knit.bendScale, 6);
  });

  it("a woven jacket's fronts and collar are fused unless it says otherwise; a knit's are not", () => {
    expect(fusedNames(model({ material: 'woolSuiting', collar: {} }))).toEqual(['collar', 'frontL', 'frontR']);
    expect(fusedNames(model({ material: 'rib', collar: {} }))).toEqual([]);
    expect(fusedNames(model({ material: 'woolSuiting', collar: {}, interfacing: [] }))).toEqual([]);
    const m = model({ material: 'rib', collar: {}, interfacing: [{ piece: 'collar', kind: 'knit' }] });
    expect(m.groups.find((g) => g.name.endsWith('__collar'))!.interfacing).toBe('knit');
  }, 240_000);

  it('is checked at the door and crosses MCP as it is', () => {
    expect(clothSpecProblems({ garment: { garment: 'jacket', interfacing: [{ piece: 'front', kind: 'horsehair' }] } }).join(' ')).toMatch(/interfacing\[0\]\.kind/);
    expect(clothSpecProblems({ garment: { garment: 'jacket', interfacing: [{ kind: 'woven' }] } }).join(' ')).toMatch(/interfacing\[0\]\.piece/);
    expect(clothFromMcp({ garment: { garment: 'jacket', interfacing: [{ piece: 'front', kind: 'knit' }] } }).garment!.interfacing).toEqual([{ piece: 'front', kind: 'knit' }]);
  });

  it('the pattern says to fuse them, and lays them out on the interfacing as well', () => {
    const m = model({ material: 'woolSuiting', collar: {} });
    const pieces = piecesFromModel(m, 'j', false);
    expect(patternSvg(pieces)).toContain('fuse woven interfacing');
    const layouts = fabricLayouts(pieces, patternLayoutOptions(), 1500);
    const inter = layouts.find((l) => l.fabric === INTERFACINGS.woven.label)!;
    expect(inter).toBeDefined();
    expect(inter.pieces.length).toBe(pieces.filter((p) => p.interfacing).length);
    expect(layouts.find((l) => l.fabric === 'woolSuiting')!.pieces.length).toBe(pieces.length);
  }, 240_000);

  it('fusing interfacing onto a padded stand collar does not promote it to a rigid flat board', () => {
    const m = model({ material: 'taffeta', collar: { stand: 0.06, standFront: 0.035, fall: 0, materialOverrides: { thickness: 0.003, young: 2e7 } } });
    expect(m.groups.find((g) => g.name.endsWith('__collar'))!.interfacing).toBe('woven');
    expect(m.boards ?? []).toEqual([]);
  }, 120_000);
});

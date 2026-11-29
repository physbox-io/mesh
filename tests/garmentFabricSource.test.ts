import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { bodyFormNode, garmentNode } from '../src/utils/cloth/clothNodes';
import { clothModel } from '../src/utils/cloth/clothModel';
import { patternSvg } from '../src/utils/cloth/patternSvg';
import { garmentShell } from '../src/utils/cloth/garmentShell';
import { clampBodyForm } from '../src/utils/cloth/bodyForm';
import { CLOTH_MATERIALS, resolveClothMaterial } from '../src/utils/cloth/clothMesh';
import type { GarmentDraft } from '../src/types/cloth';
import type { SceneNode } from '../src/types/scene';

const form = bodyFormNode('form', 'form', {});
const massOf = (m: ReturnType<typeof clothModel>) => m.invMass.reduce((s, w) => s + (w > 0 ? 1 / w : 0), 0);
const darted = (m: ReturnType<typeof clothModel>) => {
  const sleeves = m.groups.filter((g) => /sleeve/.test(g.name) && g.flat);
  return patternSvg(sleeves.map((g) => ({ name: g.name, ...g.flat! }))).split('dart point: mark through').length - 1;
};

// One fabric for a garment: what it weighs, stretches and looks like, and
// what it is darted for. The draft's set the darts and the cloth's the rest,
// so a fabric changed in the editor (which writes the draft) recut the
// garment and left it the old cloth; an override of give or ease never
// reached the dart rules at all.
describe("a garment's fabric", () => {
  it('is its draft\'s, changed in the editor: its weight and look follow', () => {
    const tee = garmentNode('tee', 'tee', { garment: 'tshirt' }, form);
    const before = clothModel(tee, new THREE.Matrix4(), [form, tee]);
    // As the Garment card writes it: the draft only.
    const recut = { ...tee, cloth: { ...tee.cloth!, garment: { ...tee.cloth!.garment!, material: 'leather' } } } as SceneNode;
    const after = clothModel(recut, new THREE.Matrix4(), [form, recut]);
    expect(before.groups.every((g) => g.material === 'jersey')).toBe(true);
    expect(after.groups.filter((g) => g.flat).every((g) => g.material === 'leather')).toBe(true);
    // Leather is 0.7 kg/m^2 against jersey's 0.16.
    expect(massOf(after) / massOf(before)).toBeGreaterThan(3);
  }, 120_000);

  it("is the cloth's when the draft names none, for its darts too", () => {
    // A long-sleeved tee, cut in a woven: its sleeve caps are darted, as a jersey's are not.
    const draft = { garment: 'tshirt', sleeve: 0.6, cuff: 0.25 } as GarmentDraft;
    const knit = garmentNode('k', 'k', draft, form);
    const woven = { ...knit, cloth: { garment: knit.cloth!.garment, material: 'leather' } } as SceneNode;
    expect(darted(clothModel(knit, new THREE.Matrix4(), [form, knit]))).toBe(0);
    expect(darted(clothModel(woven, new THREE.Matrix4(), [form, woven]))).toBeGreaterThan(0);
  }, 240_000);

  it('its overrides of give and ease reach the cap and elbow darts', () => {
    const draft = { garment: 'jacket', trims: [] } as GarmentDraft;
    const f = clampBodyForm({ elbowBend: 60 });
    const plain = garmentShell(draft, f);
    expect(plain.seams.some((s) => /^cap|^elbowDart/.test(s.name))).toBe(true);
    // A woven given a knit's stretch goes over the dome and the elbow as it is.
    const stretchy = garmentShell(draft, f, 0, resolveClothMaterial(CLOTH_MATERIALS.woven, { give: 0.3 }));
    expect(stretchy.seams.some((s) => /^cap|^elbowDart/.test(s.name))).toBe(false);
    expect(stretchy.lengthen).toBeUndefined();
  }, 240_000);

  it("a sheet's overrides are its pieces' too, not undone by the bare fabric", () => {
    const sheet = (o?: object) => ({
      id: 's', name: 's', pos: [0, 0, 1],
      cloth: { pieces: [{ name: 'p', edges: [{ id: 'a', pts: [[0, 0], [0.3, 0], [0.3, 0.3], [0, 0.3], [0, 0]] }] }], material: 'woven', spacing: 0.05, ...(o ? { materialOverrides: o } : {}) },
    }) as unknown as SceneNode;
    const soft = clothModel(sheet({ young: 2e5 }), new THREE.Matrix4(), []);
    const firm = clothModel(sheet(), new THREE.Matrix4(), []);
    // Each edge's stiffness over the material's: the override is the material, so 1, not the bare woven's 20.
    expect(Math.max(...(soft.edgeStiffness ?? [1]))).toBeCloseTo(1, 5);
    expect(soft.material.young).toBeLessThan(firm.material.young);
  });
});

// A sheet with no fabric named is modelled in jersey; the Cloth card, the
// object reply's acoustics and the scene summary said woven.
describe("a sheet's fabric when none is named", () => {
  it('is said to be the one it is modelled in', async () => {
    const { objectReply } = await import('../src/utils/objectReply');
    const { clothFabricName } = await import('../src/utils/cloth/clothFabrics');
    const sheet = {
      id: 's', name: 's', pos: [0, 0, 1], geoms: [], joints: [], children: [],
      cloth: { pieces: [{ name: 'p', edges: [{ id: 'a', pts: [[0, 0], [0.3, 0], [0.3, 0.3], [0, 0.3], [0, 0]] }] }], spacing: 0.05 },
    } as unknown as SceneNode;
    expect(clothModel(sheet, new THREE.Matrix4(), []).material.arealDensity).toBe(CLOTH_MATERIALS.jersey.arealDensity);
    expect(clothFabricName(sheet.cloth!)).toBe('jersey');
    const acoustics = objectReply(sheet).acoustics as { material?: string; arealDensityKgM2?: number } | undefined;
    expect(acoustics?.arealDensityKgM2).toBeCloseTo(CLOTH_MATERIALS.jersey.arealDensity, 6);
  });
});

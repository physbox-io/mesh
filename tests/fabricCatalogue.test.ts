// The built-in fabrics: each one's numbers from its measured units, its look,
// a sheet of it hung from two corners coming to rest (no explosion, no creep,
// barely stretched), and the dart rules reading its give and ease.

import { describe, expect, it } from 'vitest';
import type { ClothMaterialName, GarmentDraft } from '../src/types/cloth';
import { CLOTH_MATERIALS, clothBendRigidity } from '../src/utils/cloth/clothMesh';
import { FABRIC_INFO } from '../src/utils/cloth/clothFabricData';
import { CAP_NEED, capEase } from '../src/utils/cloth/garmentFullness';
import { garmentPlan } from '../src/utils/cloth/garmentPlan';
import { clampBodyForm } from '../src/utils/cloth/bodyForm';
import { weaveTexture } from '../src/components/scene/clothWeaveTexture';
import { hang, hungSheet } from './fabricHang';

const NEW: ClothMaterialName[] = [
  'chiffon', 'organza', 'tulle', 'cottonLawn', 'cottonPoplin', 'chambray', 'linen', 'silkCharmeuse', 'satin', 'crepe',
  'twill', 'corduroy', 'woolSuiting', 'woolMelton', 'flannel', 'fleece', 'frenchTerry', 'ponte', 'fusibleWoven', 'fusibleKnit', 'quilted',
];

describe('the built-in fabrics', () => {
  it('each has a name, a family, a weave and sensible numbers', () => {
    for (const k of Object.keys(CLOTH_MATERIALS) as ClothMaterialName[]) {
      const m = CLOTH_MATERIALS[k];
      expect(FABRIC_INFO[k]?.label, k).toBeTruthy();
      expect(weaveTexture(k).image.width, k).toBeGreaterThan(0);
      expect(m.arealDensity, k).toBeGreaterThan(0.01);
      expect(m.arealDensity, k).toBeLessThan(1);
      expect(m.thickness, k).toBeGreaterThan(5e-5);
      expect(m.give, k).toBeGreaterThanOrEqual(0);
      expect(m.easeIn, k).toBeGreaterThanOrEqual(0);
      for (const v of Object.values(m)) if (typeof v === 'number') expect(Number.isFinite(v), k).toBe(true);
    }
  });

  it('the measured ones are what was measured: weight, thickness, and bending rigidity in the ranges the sources give', () => {
    const D = (k: ClothMaterialName) => clothBendRigidity(CLOTH_MATERIALS[k]) * 1e6; // µN·m
    expect(CLOTH_MATERIALS.chiffon.arealDensity).toBeCloseTo(0.04, 6);
    expect(CLOTH_MATERIALS.woolMelton.thickness).toBeCloseTo(0.0025, 6);
    // Sheers and silks 0.5-5 µN·m; shirtings 3-12; worsted suiting 5-12 (FAST); coatings an order more.
    for (const k of ['chiffon', 'tulle', 'silkCharmeuse'] as const) expect(D(k), k).toBeLessThan(2);
    for (const k of ['cottonLawn', 'cottonPoplin', 'chambray'] as const) { expect(D(k), k).toBeGreaterThan(2); expect(D(k), k).toBeLessThan(12); }
    expect(D('woolSuiting')).toBeGreaterThan(5);
    expect(D('woolSuiting')).toBeLessThan(12);
    expect(D('woolMelton')).toBeGreaterThan(10 * D('woolSuiting'));
    expect(D('fusibleWoven')).toBeGreaterThan(4 * D('cottonPoplin'));
    // Silks and satins slip; napped cloth grips.
    expect(CLOTH_MATERIALS.silkCharmeuse.friction).toBeLessThan(CLOTH_MATERIALS.fleece.friction);
    // A net lets the wind through.
    expect(CLOTH_MATERIALS.tulle.windCd).toBeLessThan(CLOTH_MATERIALS.cottonLawn.windCd);
  });

  // The cap dart where the fabric neither gives nor eases what the dome needs;
  // the elbow dart where it does not give and the elbow needs more than it eases.
  it("each one's give and ease decide a jacket's cap and elbow darts", () => {
    const form = clampBodyForm({ elbowBend: 60 });
    for (const k of Object.keys(CLOTH_MATERIALS) as ClothMaterialName[]) {
      const m = CLOTH_MATERIALS[k];
      const plan = garmentPlan({ garment: 'jacket', material: k, trims: [] } as GarmentDraft, form);
      const cap = plan.seams.some((s) => s.kind === 'dart' && /^cap/.test(s.name ?? ''));
      expect(cap, k).toBe(m.give < CAP_NEED && m.easeIn <= CAP_NEED);
      if (m.give >= CAP_NEED) {
        expect(capEase(m), k).toBe(0);
        expect(plan.seams.some((s) => s.kind === 'limbDart'), k).toBe(false);
      } else {
        expect(capEase(m), k).toBe(Math.min(CAP_NEED, m.easeIn));
      }
    }
  });
});

describe('each new fabric hangs and settles', () => {
  it.each(NEW)('%s', async (k) => {
    const h = await hang(hungSheet(k));
    console.log(k, 'speed mm/s', (h.speed * 1000).toFixed(2), 'strain95 %', (h.strain95 * 100).toFixed(2), 'low', h.lo.toFixed(3));
    expect(h.finite).toBe(true);
    // Hangs below its corners (at 1.5 m), at most its own diagonal, and never flies off.
    expect(h.hi).toBeLessThan(1.52);
    expect(h.lo).toBeGreaterThan(1.5 - 0.9);
    // It has swung down: its free edge hangs well below the held one.
    expect(h.lo).toBeLessThan(1.5 - 0.4);
    expect(h.wide).toBeLessThan(0.7);
    expect(h.speed).toBeLessThan(0.01);
    expect(h.strain95).toBeLessThan(0.03);
  }, 120_000);
});

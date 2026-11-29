// An agent could not read back what it made: physics_get_object returned a
// garment's draft as written, with no resolved length, sleeve or neckline and
// no piece's flat size or strain; and a form's measurements only as set, though
// the docs said every one came back.

import { describe, expect, it } from 'vitest';
import { objectReply } from '../src/utils/objectReply';
import { bodyFormNode, garmentNode } from '../src/utils/cloth/clothNodes';
import { GARMENT_DEFAULTS } from '../src/utils/cloth/garments';
import { LAPEL_DEFAULTS } from '../src/utils/cloth/garmentCollars';
import type { ModelMirror } from '../src/types/sceneLayer';

describe('physics_get_object on a garment and its form', () => {
  const form = bodyFormNode('form', 'form', { figure: 'female' });
  const tee = garmentNode('tee', 'tee', { garment: 'tshirt', lapels: { width: 0.09 } }, form);

  it('returns the draft as the builder reads it, in millimetres', () => {
    const r = objectReply(tee, { scene: [form, tee] }) as { clothSummary: { draftResolved: Record<string, unknown> } };
    const d = r.clothSummary.draftResolved;
    expect(d.sleeve).toBeCloseTo(GARMENT_DEFAULTS.tshirt.sleeve * 1000, 9);
    expect(d.length).toBeCloseTo(GARMENT_DEFAULTS.tshirt.length * 1000, 9);
    expect(d.neckline).toBeCloseTo(GARMENT_DEFAULTS.tshirt.neckline * 1000, 9);
    expect(d.flare).toBe(GARMENT_DEFAULTS.tshirt.flare);
    expect(d.lapels).toEqual({ break: 220, width: 90, peak: 10, notch: 35, rollAt: LAPEL_DEFAULTS.rollAt, shawl: LAPEL_DEFAULTS.shawl });
    // The body's own cloth field, as written, in millimetres too.
    expect((r as unknown as { cloth: { garment: { lapels: { width: number } } } }).cloth.garment.lapels.width).toBe(90);
  }, 120_000);

  it('returns each piece\'s fabric, colour, flat size and strain, from the built model', () => {
    const model = { flexes: [{ name: 'tee__front', vertadr: 0, vertnum: 3, elems: [0, 1, 2], rgba: [1, 0, 0, 1], material: 'jersey', flat: { uv: [[0, 0], [0.5, 0], [0.25, 0.7]], outline: [0, 1, 2], strain95: 0.0123 } }] } as unknown as ModelMirror;
    const r = objectReply(tee, { scene: [form, tee], model }) as { clothSummary: { pieceDetails: unknown[] } };
    // Its outline too, as the points `outlines` moves, in mm.
    expect(r.clothSummary.pieceDetails).toEqual([{ name: 'front', material: 'jersey', rgba: [1, 0, 0, 1], flatMm: [500, 700], strain95: 0.0123, outlineMm: [[0, 0], [500, 0], [250, 700]] }]);
  });

  it('returns every form measurement as built, unset ones filled, lengths in mm and the pose in degrees', () => {
    const r = objectReply(form, { scene: [form] }) as { bodyFormAsBuilt: Record<string, number>; bodyForm: Record<string, number> };
    for (const k of ['inseam', 'rise', 'thigh', 'wrist', 'backLength', 'bustSpan', 'chest', 'waist', 'hip', 'outseam']) {
      expect(typeof r.bodyFormAsBuilt[k], k).toBe('number');
      expect(r.bodyFormAsBuilt[k], k).toBeGreaterThan(50);
    }
    expect(r.bodyFormAsBuilt.height).toBeCloseTo(form.bodyForm!.height * 1000, 1);
    expect(r.bodyFormAsBuilt.armAngle).toBe(form.bodyForm!.armAngle);
    expect(r.bodyForm.height).toBeCloseTo(form.bodyForm!.height * 1000, 9);
    expect(r.bodyForm.armAngle).toBe(form.bodyForm!.armAngle);
  });
});

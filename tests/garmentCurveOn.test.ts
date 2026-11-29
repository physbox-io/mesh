// A line drawn on a piece sewn on (a collar, a pocket) was projected onto the
// garment under it too and cut its cloth there. A line now belongs to the
// piece it was drawn on (GarmentCurve.on): the garment's own cloth is cut
// only by lines drawn on it.

import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { clothModel } from '../src/utils/cloth/clothModel';
import { bodyFormNode, garmentNode } from '../src/utils/cloth/clothNodes';
import { draftLines, penCurve, shellLines } from '../src/utils/cloth/garmentCurves';
import type { GarmentCurve, GarmentDraft } from '../src/types/cloth';

const form = bodyFormNode('form', 'form', { figure: 'female' });
const build = (draft: Omit<GarmentDraft, 'fitTo'>) => { const n = garmentNode('g', 'g', draft, form); return clothModel(n, new THREE.Matrix4(), [form, n]); };

describe('a line belongs to the piece it is drawn on', () => {
  it('the pen marks a line drawn on a piece sewn on as its own; its mirror is on the piece\'s pair', () => {
    const c = penCurve([[0.08, -0.1, 1.1], [0.1, -0.1, 1.05], [0.12, -0.1, 1.0]], 'cut', true, [], 'pocket_frontL')!;
    expect(c.on).toBe('pocket_frontL');
    const both = draftLines([c]);
    expect(both.map((l) => l.on).sort()).toEqual(['pocket_frontL', 'pocket_frontR']);
    expect(shellLines([c])).toEqual([]);
    expect(penCurve([[0, -0.1, 1.1], [0.05, -0.1, 1.0]], 'cut', false, [])!.on).toBeUndefined();
  });

  it('a cut on a piece sewn on leaves the garment under it whole', () => {
    // Across the front, from the side seam in past the middle and back out.
    const across: GarmentCurve = { name: 'c', kind: 'cut', points: [[0.25, -0.12, 0.95], [0.1, -0.16, 0.9], [-0.05, -0.16, 0.95], [-0.2, -0.13, 1.0]] };
    const plain = build({ garment: 'tshirt', material: 'woven' });
    const onGarment = build({ garment: 'tshirt', material: 'woven', curves: [across] });
    const onPiece = build({ garment: 'tshirt', material: 'woven', curves: [{ ...across, on: 'frill' }] });
    const count = (m: ReturnType<typeof build>) => m.groups.filter((g) => !g.flat?.source).reduce((a, g) => a + g.particles.length, 0);
    expect(count(onGarment)).not.toBe(count(plain));
    expect(count(onPiece)).toBe(count(plain));
    expect(onPiece.warnings?.some((w) => w.startsWith("curves[0].on 'frill' names no piece sewn on"))).toBe(true);
  }, 240_000);
});

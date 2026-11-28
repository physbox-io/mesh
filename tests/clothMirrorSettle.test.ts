import { describe, expect, it } from 'vitest';
import { bodyFormNode, garmentNode } from '../src/utils/cloth/clothNodes';
import { mirrorCloth } from '../src/utils/cloth/clothMirrorSim';
import { clothRun } from './clothSimHarness';

// Cloth that starts the same either side settles the same either side: the
// solver's order no longer leans it to one side.
describe('a settle the same either side', () => {
  // Two triangles either side of the middle, sharing an edge on it.
  const x = [0, 0, 0, 0, 0, 1, 1, 0, 0.5, -1, 0, 0.5];
  const edges = [0, 1, 1, 2, 2, 0, 1, 3, 3, 0];
  it('pairs each particle with its mirror image, where the cloth is the same either side', () => {
    const m = mirrorCloth(4, x, [1, 1, 1, 1], edges, [1, 1.1, 1.1, 1.1, 1.1], [])!;
    expect(Array.from(m.mirror)).toEqual([0, 1, 3, 2]);
  });
  it('and not where it differs: an edge longer, a particle heavier, a stitch one side', () => {
    expect(mirrorCloth(4, x, [1, 1, 1, 1], edges, [1, 1.1, 1.1, 1.2, 1.1], [])).toBeNull();
    expect(mirrorCloth(4, x, [1, 1, 2, 1], edges, [1, 1.1, 1.1, 1.1, 1.1], [])).toBeNull();
    expect(mirrorCloth(4, x, [1, 1, 1, 1], edges, [1, 1.1, 1.1, 1.1, 1.1], [2, 0])).toBeNull();
  });

  it('a t-shirt on a form settles to exact mirror images either side', async () => {
    const form = bodyFormNode('form', 'form', { figure: 'female' });
    const tee = garmentNode('tee', 'tee', { garment: 'tshirt' }, form);
    const r = await clothRun([form, tee]);
    const m = r.models[0], n = m.invMass.length, x0 = m.x0, xs = r.sim.x;
    let pairs = 0, worst = 0;
    const at = new Map<string, number>();
    for (let i = 0; i < n; i++) at.set(`${x0[3 * i].toFixed(9)},${x0[3 * i + 1].toFixed(9)},${x0[3 * i + 2].toFixed(9)}`, i);
    for (let i = 0; i < n; i++) {
      const j = at.get(`${(x0[3 * i] === 0 ? 0 : -x0[3 * i]).toFixed(9)},${x0[3 * i + 1].toFixed(9)},${x0[3 * i + 2].toFixed(9)}`);
      if (j === undefined) continue;
      pairs++;
      worst = Math.max(worst, Math.hypot(xs[3 * i] + xs[3 * j], xs[3 * i + 1] - xs[3 * j + 1], xs[3 * i + 2] - xs[3 * j + 2]));
    }
    expect(pairs).toBeGreaterThan(0.95 * n);
    // Settled one side 13 mm from the other's mirror image before.
    expect(worst).toBeLessThan(1e-9);
  }, 120_000);
});

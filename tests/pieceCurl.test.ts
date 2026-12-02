import { describe, expect, it } from 'vitest';
import { bodyFormNode, garmentNode } from '../src/utils/cloth/clothNodes';
import { clothRun } from './clothSimHarness';
import { clothCrossings } from './clothIntersections';

const widestStitch = (x: ArrayLike<number>, st: Int32Array) => {
  let gap = 0;
  for (let k = 0; k < st.length; k += 2) {
    gap = Math.max(
      gap,
      Math.hypot(x[3 * st[k]] - x[3 * st[k + 1]], x[3 * st[k] + 1] - x[3 * st[k + 1] + 1], x[3 * st[k] + 2] - x[3 * st[k + 1] + 2]),
    );
  }
  return gap;
};

describe('pieces layout curling and clearance', () => {
  const form = bodyFormNode('form', 'form');

  it('unlined jacket at 80 deg elbow closes all seams well under 8 mm with 0 crossings', async () => {
    const jacket = garmentNode('jacket', 'jacket', { garment: 'jacket' }, form);
    jacket.cloth!.layout = 'pieces';
    const r = await clothRun([form, jacket]);
    const m = r.models[0], x = r.sim.x;
    const piece: string[] = [];
    for (const gr of m.groups) for (const p of gr.particles) piece[p] = gr.name;
    expect(clothCrossings(m.x0, m.tris, m.stitches, (i) => piece[i] ?? '').length).toBe(0);
    const st = (r.sim as unknown as { stitches: Int32Array }).stitches;
    expect(widestStitch(x, st)).toBeLessThan(0.008);
    expect(r.crossings().length).toBe(0);
  }, 300_000);

  it('trousers start clear at the hips and sew closed with 0 crossings', async () => {
    const trousers = garmentNode('trousers', 'trousers', { garment: 'trousers' }, form);
    trousers.cloth!.layout = 'pieces';
    const r = await clothRun([form, trousers]);
    const m = r.models[0], x = r.sim.x;
    const piece: string[] = [];
    for (const gr of m.groups) for (const p of gr.particles) piece[p] = gr.name;
    expect(clothCrossings(m.x0, m.tris, m.stitches, (i) => piece[i] ?? '').length).toBe(0);
    const st = (r.sim as unknown as { stitches: Int32Array }).stitches;
    expect(widestStitch(x, st)).toBeLessThan(0.012);
    expect(r.crossings().length).toBe(0);
  }, 300_000);
});

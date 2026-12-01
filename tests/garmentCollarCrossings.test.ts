// A collar modelled through itself. A notched jacket (lapels, collar,
// buttons) started with 40-57 of its collar's edges through its own cloth
// and settled with them: run on along the lapels' gorges, the collar stood
// its stand up from a gorge that, folded back with the lapel, turns back on
// itself at the roll line's top, so the stand's ribbon and the fall off the
// neckline's end were modelled through each other; the gorge's columns fell
// each its own way and met short of the collar's edge; an end column took
// the other side of the run from its neighbour (an opening's at the centre
// front, its fall down the stand's inside). Counted as tests/clothIntersections
// counts it: an edge through a triangle it is not joined to. A shawl's
// stood its full stand along its gorges, folded back on itself there.

import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { bodyFormNode, garmentNode } from '../src/utils/cloth/clothNodes';
import { clothModel } from '../src/utils/cloth/clothModel';
import type { GarmentDraft } from '../src/types/cloth';
import { clothCrossings } from './clothIntersections';
import { clothRun } from './clothSimHarness';

const notched: GarmentDraft = { garment: 'jacket', lapels: {}, collar: {}, trims: [{ kind: 'button', along: 'opening', fastened: true }] };

function crossingsAtStart(d: GarmentDraft, figure: 'female' | 'male', layer = 0): number {
  const form = bodyFormNode('form', 'form', { figure });
  const g = garmentNode('g', 'g', d, form);
  g.cloth!.layer = layer;
  const m = clothModel(g, new THREE.Matrix4(), [form, g]);
  const piece: string[] = [];
  for (const gr of m.groups) for (const p of gr.particles) piece[p] = gr.name;
  return clothCrossings(m.x0, m.tris, m.stitches, (i) => piece[i] ?? '').length;
}

describe('a collar is modelled clear of itself', () => {
  it('a notched jacket\'s, either figure, worn next to the body or over a layer', () => {
    for (const figure of ['female', 'male'] as const) {
      for (const layer of [0]) expect(crossingsAtStart(notched, figure, layer), `${figure} layer ${layer}`).toBe(0);
    }
    expect(crossingsAtStart({ garment: 'jacket', lapels: {}, collar: {} }, 'male', 2)).toBe(0);
  });

  it('with its stand cut apart, a point and a rounded corner, or round an opening with no lapels', () => {
    for (const figure of ['female', 'male'] as const) {
      expect(crossingsAtStart({ garment: 'jacket', lapels: {}, collar: { separateStand: true } }, figure)).toBe(0);
      expect(crossingsAtStart({ garment: 'jacket', lapels: {}, collar: { point: 0.02, round: 0.01 } }, figure)).toBe(0);
      expect(crossingsAtStart({ garment: 'jacket', collar: {} }, figure)).toBe(0);
      expect(crossingsAtStart({ garment: 'dress', collar: {} }, figure)).toBe(0);
      // A long point alone: its corner's rows reached past the gorge's end
      // through the fall beside it (2 crossings, female, before the grid was
      // put right where it crossed).
      expect(crossingsAtStart({ garment: 'jacket', lapels: {}, collar: { point: 0.03 } }, figure), `${figure} point`).toBe(0);
    }
  }, 120_000);

  // A shawl collar, cut in one with the fronts: stood its full height along
  // the gorges, its default started with 84-124 edges through itself, and a
  // short-standed one 8-14 (put right as modelled, then set down on the
  // garment as worn, 2 came back).
  it('a shawl collar, as it comes and short-standed', () => {
    const short: GarmentDraft = {
      garment: 'jacket', material: 'woven', ease: 0.16, length: 0.26, neckline: 0.05,
      lapels: { break: 0.24, width: 0.07, peak: 0, shawl: true }, collar: { stand: 0.015, standFront: 0.005, fall: 0.06 },
    };
    for (const figure of ['female', 'male'] as const) {
      expect(crossingsAtStart({ garment: 'jacket', lapels: { shawl: true }, collar: {} }, figure), `${figure} default`).toBe(0);
      expect(crossingsAtStart(short, figure), `${figure} short`).toBe(0);
    }
  });

  it('and settles so', async () => {
    for (const figure of ['female', 'male'] as const) {
      const form = bodyFormNode('form', 'form', { figure });
      const g = garmentNode('g', 'g', notched, form);
      const r = await clothRun([form, g]);
      expect(r.crossings().length).toBe(0);
      r.run(1);
      expect(r.crossings().length).toBe(0);
    }
  }, 600_000);
});

// A wide button stand modelled through the front it laps over. The strip a
// buttoned opening's lapping front runs on over the other was meshed two rows
// across whatever its width, so at 0.18 m (a double-breasted lap) its 9 cm
// triangles were chords round the chest that sagged ~7 mm through a front
// they were held 3.5 mm off: 241-288 crossings at the start (female), 580-679
// (male), the notched and plain jacket alike. Meshed as fine as the front, a
// female front's waist dart still folded it: laid through the front's flat
// pattern, its far rows fell in the wedge the dart takes out and all came to
// rest on one leg of it (3 crossings). Now laid across the front as worn, it
// starts clear at every width up to 0.18 m on either figure. Wider than the
// front is across near the top of the opening (0.25 m), it runs off the
// front's edge, and says so. Counted as tests/clothIntersections counts it.

import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { bodyFormNode, garmentNode } from '../src/utils/cloth/clothNodes';
import { clothModel } from '../src/utils/cloth/clothModel';
import type { GarmentDraft } from '../src/types/cloth';
import { clothCrossings } from './clothIntersections';

const jacket = (stand: number | undefined, lapels: boolean): GarmentDraft => ({
  garment: 'jacket', ...(lapels ? { lapels: {}, collar: {} } : {}),
  trims: [{ kind: 'button', along: 'opening', fastened: true, ...(stand === undefined ? {} : { stand }) }],
});

function atStart(d: GarmentDraft, figure: 'female' | 'male') {
  const form = bodyFormNode('form', 'form', { figure });
  const g = garmentNode('g', 'g', d, form);
  const m = clothModel(g, new THREE.Matrix4(), [form, g]);
  const piece: string[] = [];
  for (const gr of m.groups) for (const p of gr.particles) piece[p] = gr.name;
  return { crossings: clothCrossings(m.x0, m.tris, m.stitches, (i) => piece[i] ?? '').length, warnings: (m.warnings ?? []).filter((w) => w.includes('.stand ')) };
}

describe('a button stand is modelled clear of the fronts', () => {
  it('at any width up to a double-breasted lap, either figure, with lapels or without', () => {
    for (const lapels of [true, false]) for (const stand of [undefined, 0.05, 0.1, 0.14, 0.18]) for (const figure of ['female', 'male'] as const) {
      const r = atStart(jacket(stand, lapels), figure);
      expect(r.crossings, `${figure} ${lapels ? 'notched' : 'plain'} stand ${stand ?? 'default'}`).toBe(0);
      expect(r.warnings).toEqual([]);
    }
  }, 600_000);

  it('wider than the front it laps over, says so', () => {
    const r = atStart(jacket(0.25, false), 'female');
    expect(r.warnings.length).toBe(1);
    expect(r.warnings[0]).toMatch(/^trims\[0\]\.stand 0\.25 m laps past the edge of the front under it, which is about 0\.\d\d m across/);
  }, 120_000);
});

// A sleeveless garment's armholes, cut round each arm from its root on: cut
// round the root on every side (a ball there), the cut reached over the
// shoulder to the neck and took the shoulder away, so the front and back met
// nowhere above the arms, the neckline was two open runs, and each armhole an
// extra open run across the shoulder's top beside the real one.

import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { bodyFormNode, garmentNode } from '../src/utils/cloth/clothNodes';
import { chainLineRuns, clothModel } from '../src/utils/cloth/clothModel';

describe('a sleeveless garment keeps its shoulders', () => {
  it('each armhole and the neckline one closed line, either figure', () => {
    for (const figure of ['female', 'male'] as const) for (const garment of ['tshirt', 'dress'] as const) {
      const form = bodyFormNode('form', 'form', { figure });
      const g = garmentNode('g', 'g', { garment, sleeve: 0 }, form);
      const m = clothModel(g, new THREE.Matrix4(), [form, g]);
      for (const line of ['armholeL', 'armholeR', 'neckline']) {
        const runs = chainLineRuns(m.lines ?? [], line);
        expect(runs.map((r) => r.closed), `${figure} ${garment} ${line}`).toEqual([true]);
      }
    }
  }, 600_000);
});

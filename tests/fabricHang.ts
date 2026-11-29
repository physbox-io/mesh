// A sheet of a fabric let fall from two corners and left to hang: the drape
// test every fabric has to pass (tests/fabricCatalogue, tests/sceneFabrics).

import type { SceneNode } from '../src/types/scene';
import type { ClothSpec } from '../src/types/cloth';
import { clothRun, percentile } from './clothSimHarness';

const square = (s: number) => [
  { id: 'bottom', pts: [[-s / 2, -s / 2], [s / 2, -s / 2]] },
  { id: 'right', pts: [[s / 2, -s / 2], [s / 2, s / 2]] },
  { id: 'top', pts: [[s / 2, s / 2], [-s / 2, s / 2]] },
  { id: 'left', pts: [[-s / 2, s / 2], [-s / 2, -s / 2]] },
] as NonNullable<ClothSpec['pieces']>[number]['edges'];

/** A 0.6 m square of `material`, flat and level, let fall from two corners of one edge: it swings down and has to come to rest. */
export const hungSheet = (material: string, extra: Partial<ClothSpec> = {}): SceneNode => ({
  id: 'sheet', name: 'sheet', pos: [0, 0, 1.5], geoms: [], joints: [], children: [],
  cloth: {
    pieces: [{ name: 'p', edges: square(0.6), placement: { kind: 'plane', origin: [0, 0, 0], uAxis: [1, 0, 0], vAxis: [0, 1, 0] } }],
    material, spacing: 0.04, sewTime: 0,
    ties: [{ piece: 'p', edge: 'top', at: 0 }, { piece: 'p', edge: 'left', at: 0 }],
    ...extra,
  },
} as unknown as SceneNode);

/** Let fall and hung for 8 s: where it comes to rest, how fast it still moves, how far it stretched. */
export async function hang(node: SceneNode) {
  const r = await clothRun([node]);
  r.run(8);
  let finite = true, lo = Infinity, hi = -Infinity, wide = 0;
  for (let i = 0; i < r.sim.n; i++) {
    const [x, y, z] = [r.sim.x[3 * i], r.sim.x[3 * i + 1], r.sim.x[3 * i + 2]];
    if (![x, y, z].every(Number.isFinite)) finite = false;
    lo = Math.min(lo, z); hi = Math.max(hi, z); wide = Math.max(wide, Math.abs(x), Math.abs(y));
  }
  return { finite, lo, hi, wide, speed: r.speedOver(0.5), strain95: percentile(r.strains(), 0.95) };
}

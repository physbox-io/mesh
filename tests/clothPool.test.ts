// The cloth solver's helper threads (utils/cloth/clothPool) split body contact
// by point and the stretch pass by island; the shares touch no particle in
// common, so the cloth ends bit for bit where it does on one thread.

import { afterAll, describe, expect, it } from 'vitest';
import { sheetNode } from '../src/utils/cloth/clothSheet';
import type { SceneNode } from '../src/types/scene';
import { CMD_AIR, CMD_CCD_EE, CMD_CCD_FILL, CMD_CCD_PT, CMD_COLLIDE, CMD_COLOUR_SLICE, CMD_LAYER, CMD_PASS, CMD_SELF_LIST, CMD_SELF_SEARCH, CMD_HASH_FILL, setClothPool, type ClothPool } from '../src/utils/cloth/clothPool';
import { setClothBackend } from '../src/utils/cloth/clothBackend';
import { ClothSim } from '../src/utils/cloth/xpbd';
import { clothRun, setHarnessPoolEnabled } from './clothSimHarness';
import { nodeClothPool } from './clothPoolNode';

setHarnessPoolEnabled(false);

/** A sheet over a ball and one over a box (two islands), and a third dropped onto the first: cloth meets cloth. */
const scene = (): SceneNode[] => {
  const ball = { id: 'ball', name: 'ball', pos: [-0.4, 0, 0.3], geoms: [{ name: 'ball_g', type: 'sphere', size: [0.15], rgba: [1, 1, 1, 1] }], joints: [], children: [] } as unknown as SceneNode;
  const table = { id: 'table', name: 'table', pos: [0.4, 0, 0.3], geoms: [{ name: 'table_g', type: 'box', size: [0.2, 0.2, 0.3], rgba: [0.6, 0.6, 0.6, 1] }], joints: [], children: [] } as unknown as SceneNode;
  const a = sheetNode([ball, table], ball);
  const b = sheetNode([ball, table, a], table);
  b.cloth = { ...b.cloth!, layer: 2 } as never;
  const c = sheetNode([ball, table, a, b], ball);
  c.pos = [c.pos[0] + 0.05, c.pos[1], c.pos[2] + 0.12];
  // Not kept off other cloth by contact: only continuous collision stops it going through the first.
  c.cloth = { ...c.cloth!, selfCollide: false } as never;
  return [ball, table, a, b, c];
};

let pool: ClothPool | null = null;
// Split however few points are in contact: the test is that splitting changes nothing.
const splitFrom = ClothSim.splitFrom;
ClothSim.splitFrom = 1;
afterAll(() => { setClothPool(null); pool?.terminate(); ClothSim.splitFrom = splitFrom; });

/* eslint-disable @typescript-eslint/no-explicit-any */
describe('cloth helper threads', () => {
  it('split by point and by island, the cloth ends bit-identical to one thread', async () => {
    const alone = await clothRun(scene());
    pool = await nodeClothPool(3);
    setClothPool(pool);
    const split = await clothRun(scene());
    setClothPool(null);
    // It is the split one: its arrays are shared, the helpers hold it, and it has islands to share.
    expect(split.sim.x.buffer).toBeInstanceOf(SharedArrayBuffer);
    expect(pool.serves(split.sim)).toBe(true);
    expect((split.sim as any).islandShares?.length).toBeGreaterThan(1);
    expect(Array.from(split.sim.x)).toEqual(Array.from(alone.sim.x));
    const handed = (c: number) => pool!.handed.get(c) ?? 0;
    const before = [CMD_COLLIDE, CMD_PASS, CMD_CCD_PT, CMD_CCD_EE].map(handed);
    alone.run(0.6); split.run(0.6);
    expect(pool.serves(split.sim)).toBe(true);
    const after = [CMD_COLLIDE, CMD_PASS, CMD_CCD_PT, CMD_CCD_EE].map(handed);
    expect(after[0] - before[0]).toBeGreaterThan(1000);
    expect(after[1] - before[1]).toBeGreaterThan(1000);
    // Continuous collision split too, and it met something (the third sheet falls onto the first).
    expect(after[2] - before[2]).toBeGreaterThan(30);
    expect(after[3] - before[3]).toBeGreaterThan(30);
    expect(split.sim.ccdTotals.met).toBeGreaterThan(0);
    // Self contact's lists, at each rebuild.
    expect(handed(CMD_SELF_LIST)).toBeGreaterThan(10);
    expect(handed(CMD_SELF_SEARCH)).toBeGreaterThan(100);
    expect(handed(CMD_HASH_FILL)).toBeGreaterThan(10);
    expect(handed(CMD_CCD_FILL)).toBeGreaterThan(60);
    expect(split.sim.ccdTotals).toEqual(alone.sim.ccdTotals);
    // And the air, still and in a turbulent wind.
    const air = handed(CMD_AIR);
    alone.run(0.3, { wind: [3, 1, 0] }); split.run(0.3, { wind: [3, 1, 0] });
    expect(handed(CMD_AIR) - air).toBeGreaterThanOrEqual(170);
    expect(Array.from(split.sim.x)).toEqual(Array.from(alone.sim.x));
    expect(split.sim.consumeAeroTelemetry(1.225, false)).toEqual(alone.sim.consumeAeroTelemetry(1.225, false));
    expect(Array.from(split.sim.x)).toEqual(Array.from(alone.sim.x));
    expect(Array.from(split.sim.v)).toEqual(Array.from(alone.sim.v));
  }, 300_000);

  it('layer contacts split by point, bit-identical', async () => {
    const square = (s: number) => [
      { id: 'bottom', pts: [[-s / 2, -s / 2], [s / 2, -s / 2]] },
      { id: 'right', pts: [[s / 2, -s / 2], [s / 2, s / 2]] },
      { id: 'top', pts: [[s / 2, s / 2], [-s / 2, s / 2]] },
      { id: 'left', pts: [[-s / 2, s / 2], [-s / 2, -s / 2]] },
    ];
    const layered = (id: string, side: number, z: number, layer: number) => ({
      id, name: id, pos: [0, 0, z],
      cloth: { pieces: [{ name: id, edges: square(side), placement: { kind: 'plane' } }], spacing: 0.015, sewTime: 0, layer },
    } as unknown as SceneNode);
    const ball = { id: 'ball', name: 'ball', pos: [0, 0, 0.2], geoms: [{ name: 'ball_g', type: 'sphere', size: [0.12], rgba: [1, 1, 1, 1] }], joints: [], children: [] } as unknown as SceneNode;
    const sc = () => [ball, layered('inner', 0.5, 0.34, 1), layered('outer', 0.4, 0.38, 2)];
    const alone = await clothRun(sc());
    pool ??= await nodeClothPool(3);
    setClothPool(pool);
    const split = await clothRun(sc());
    setClothPool(null);
    expect((split.sim as any).layers.active).toBe(true);
    const before = pool.handed.get(CMD_LAYER) ?? 0;
    alone.run(0.5); split.run(0.5);
    expect((pool.handed.get(CMD_LAYER) ?? 0) - before).toBeGreaterThan(100);
    expect(Array.from(split.sim.x)).toEqual(Array.from(alone.sim.x));
  }, 300_000);

  it('a cloth built after lets the first go, which then runs on alone', async () => {
    pool ??= await nodeClothPool(3);
    setClothPool(pool);
    const first = await clothRun(scene());
    const second = await clothRun(scene());
    setClothPool(null);
    expect(pool.serves(first.sim)).toBe(false);
    expect(pool.serves(second.sim)).toBe(true);
    const alone = await clothRun(scene());
    first.run(0.2); second.run(0.2); alone.run(0.2);
    expect(Array.from(first.sim.x)).toEqual(Array.from(alone.sim.x));
    expect(Array.from(second.sim.x)).toEqual(Array.from(alone.sim.x));
  }, 300_000);

  it('single-island cloth splits graph-coloured XPBD passes and settlePass across helpers, bit-identical to coloured backend', async () => {
    const ball = { id: 'ball', name: 'ball', pos: [0, 0, 0.3], geoms: [{ name: 'ball_g', type: 'sphere', size: [0.15], rgba: [1, 1, 1, 1] }], joints: [], children: [] } as unknown as SceneNode;
    const one = () => [ball, sheetNode([ball], ball)];

    // Reference: single-threaded ColouredBackend (exact same colour schedule, 1 thread).
    setClothBackend('coloured');
    const ref = await clothRun(one());
    setClothBackend('cpu');

    // Pooled CpuBackend on a single island: automatically uses graph-coloured slices over ClothPool.
    pool ??= await nodeClothPool(3);
    setClothPool(pool);
    const beforeSlice = pool.handed.get(CMD_COLOUR_SLICE) ?? 0;
    const split = await clothRun(one());
    setClothPool(null);

    expect((split.sim as any).islandShares).toBeNull();
    expect(pool.serves(split.sim)).toBe(true);
    // Initial settlePass() during buildClothWorld should already have dispatched coloured slices.
    expect((pool.handed.get(CMD_COLOUR_SLICE) ?? 0) - beforeSlice).toBeGreaterThan(0);
    expect(Array.from(split.sim.x)).toEqual(Array.from(ref.sim.x));

    const beforeRun = pool.handed.get(CMD_COLOUR_SLICE) ?? 0;
    ref.run(0.3);
    split.run(0.3);
    expect((pool.handed.get(CMD_COLOUR_SLICE) ?? 0) - beforeRun).toBeGreaterThan(500);
    expect(Array.from(split.sim.x)).toEqual(Array.from(ref.sim.x));
    expect(Array.from(split.sim.v)).toEqual(Array.from(ref.sim.v));
  }, 300_000);
});

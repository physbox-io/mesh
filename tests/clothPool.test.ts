// The cloth solver's helper threads (utils/cloth/clothPool) split body contact
// by point and the stretch pass by island; the shares touch no particle in
// common, so the cloth ends bit for bit where it does on one thread.

import { afterAll, describe, expect, it } from 'vitest';
import { sheetNode } from '../src/utils/cloth/clothSheet';
import type { SceneNode } from '../src/types/scene';
import { CMD_COLLIDE, CMD_PASS, setClothPool, type ClothPool } from '../src/utils/cloth/clothPool';
import { ClothSim } from '../src/utils/cloth/xpbd';
import { clothRun } from './clothSimHarness';
import { nodeClothPool } from './clothPoolNode';

/** Two sheets over a ball and a box (two islands), and a third over both, sewn to nothing. */
const scene = (): SceneNode[] => {
  const ball = { id: 'ball', name: 'ball', pos: [-0.4, 0, 0.3], geoms: [{ name: 'ball_g', type: 'sphere', size: [0.15], rgba: [1, 1, 1, 1] }], joints: [], children: [] } as unknown as SceneNode;
  const table = { id: 'table', name: 'table', pos: [0.4, 0, 0.3], geoms: [{ name: 'table_g', type: 'box', size: [0.2, 0.2, 0.3], rgba: [0.6, 0.6, 0.6, 1] }], joints: [], children: [] } as unknown as SceneNode;
  const a = sheetNode([ball, table], ball);
  const b = sheetNode([ball, table, a], table);
  b.cloth = { ...b.cloth!, layer: 2 } as never;
  return [ball, table, a, b];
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
    const before = { collide: pool.handed.get(CMD_COLLIDE) ?? 0, pass: pool.handed.get(CMD_PASS) ?? 0 };
    alone.run(0.6); split.run(0.6);
    expect(pool.serves(split.sim)).toBe(true);
    expect(pool.handed.get(CMD_COLLIDE)! - before.collide).toBeGreaterThan(1000);
    expect(pool.handed.get(CMD_PASS)! - before.pass).toBeGreaterThan(1000);
    expect(Array.from(split.sim.x)).toEqual(Array.from(alone.sim.x));
    expect(Array.from(split.sim.v)).toEqual(Array.from(alone.sim.v));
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
});

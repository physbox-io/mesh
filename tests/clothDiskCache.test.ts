// The cloth disk cache the tests run with (tests/clothDiskCache.ts) gives back
// what a cold run computes, bit for bit: each preset's models, and its cloth
// as built, settled and run a moment, the same bytes with the cache cold,
// filling, and full.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { SceneNode } from '../src/types/scene';
import { PRESETS } from '../src/presets/presetScenes';
import { diskClothMemo, importClosure, newStats, pruneCache, type CacheStats } from './clothDiskCache';

/**
 * Where two values first differ, bit for bit (every number by Object.is, so
 * -0 is not 0; each typed array by its type and bytes; keys in order), or
 * null. Not by v8.serialize's bytes: those differ for the same numbers held
 * as small integers or as doubles.
 */
function firstDifference(a: unknown, b: unknown, at = '$'): string | null {
  if (typeof a !== typeof b) return `${at}: ${typeof a} vs ${typeof b}`;
  if (typeof a === 'number') return Object.is(a, b) ? null : `${at}: ${a} vs ${b}`;
  if (!a || typeof a !== 'object') return a === b ? null : `${at}: ${String(a)} vs ${String(b)}`;
  if (!b || typeof b !== 'object') return `${at}: object vs ${String(b)}`;
  if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return `${at}: prototypes differ`;
  if (ArrayBuffer.isView(a)) {
    const x = Buffer.from(a.buffer, a.byteOffset, a.byteLength), y = Buffer.from((b as ArrayBufferView).buffer, (b as ArrayBufferView).byteOffset, (b as ArrayBufferView).byteLength);
    return x.equals(y) ? null : `${at}: typed array bytes differ`;
  }
  if (a instanceof Map) return firstDifference([...a], [...(b as Map<unknown, unknown>)], `${at}<map>`);
  if (a instanceof Set) return firstDifference([...a], [...(b as Set<unknown>)], `${at}<set>`);
  const ka = Object.keys(a), kb = Object.keys(b);
  if (ka.join() !== kb.join()) return `${at}: keys ${ka.join()} vs ${kb.join()}`;
  for (const k of ka) {
    const d = firstDifference((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], `${at}.${k}`);
    if (d) return d;
  }
  return null;
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-cloth-cache-'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

/** A preset's cloth built, settled and run 0.05 s, from fresh modules (no model kept in memory), with `memo` set or none. */
async function run(name: string, stats: CacheStats | null) {
  vi.resetModules();
  const { setClothMemo } = await import('../src/utils/cloth/clothMemo');
  setClothMemo(stats ? diskClothMemo(dir, stats) : null);
  const { clothRun } = await import('./clothSimHarness');
  const r = await clothRun(structuredClone(PRESETS[name].scene.nodes) as SceneNode[]);
  const models = structuredClone(r.models);
  const settled = r.sim.state();
  r.run(0.05);
  const ran = r.sim.state();
  setClothMemo(null);
  return { models, settled, ran };
}

describe('cloth disk cache', () => {
  for (const name of ['tshirt_on_form', 'shirt_and_jacket_on_form', 'flag_in_wind']) {
    it(`${name}: cold, filling and warm runs are the same bytes`, async () => {
      const cold = await run(name, null);
      const filling = newStats(), warm = newStats();
      const first = await run(name, filling);
      const second = await run(name, warm);
      expect(filling.misses).toBeGreaterThan(0);
      expect(warm.misses, JSON.stringify([filling.byName, warm.byName])).toBe(0);
      expect(warm.hits).toBeGreaterThan(0);
      for (const r of [first, second]) {
        expect(firstDifference(r.models, cold.models)).toBeNull();
        expect(firstDifference(r.settled, cold.settled)).toBeNull();
        expect(firstDifference(r.ran, cold.ran)).toBeNull();
      }
    }, 300_000);
  }

  it('a mesh distance grid comes back a grid, the same', async () => {
    vi.resetModules();
    const { buildSdf } = await import('../src/utils/cloth/clothColliders');
    const { SdfGrid } = await import('../src/utils/cloth/clothShapes');
    const { setClothMemo } = await import('../src/utils/cloth/clothMemo');
    // A unit cube, wound outward.
    const pts = [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]];
    const tris = [0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 1, 2, 6, 1, 6, 5, 2, 3, 7, 2, 7, 6, 3, 0, 4, 3, 4, 7];
    const cold = buildSdf(pts, tris);
    const stats = newStats();
    setClothMemo(diskClothMemo(dir, stats));
    buildSdf(pts, tris);
    const warm = buildSdf(pts, tris);
    setClothMemo(null);
    expect(stats.hits).toBe(1);
    expect(warm).toBeInstanceOf(SdfGrid);
    expect(firstDifference({ ...warm }, { ...cold })).toBeNull();
    for (const p of [[0.5, 0.5, 0.5], [1.2, 0.3, 0.4], [-0.1, 0.5, 0.9]]) expect(warm.value(p[0], p[1], p[2])).toBe(cold.value(p[0], p[1], p[2]));
  });

  it('keys each function by the source of every module it imports', () => {
    const rel = (f: string) => path.relative(path.resolve(__dirname, '..'), f);
    const model = importClosure('src/utils/cloth/clothModel.ts').map(rel);
    for (const f of ['src/utils/cloth/garmentShell.ts', 'src/utils/cloth/garmentFlatten.ts', 'src/utils/cloth/bodyForm.ts', 'src/utils/cloth/formSdf.ts', 'src/types/cloth.ts']) expect(model).toContain(f);
    expect(importClosure('src/utils/cloth/clothColliders.ts').map(rel)).toContain('src/utils/cloth/clothShapes.ts');
  });

  it('evicts the least recently used past its cap', () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-cloth-prune-'));
    try {
      fs.mkdirSync(path.join(d, 'ab'));
      for (let i = 0; i < 4; i++) {
        const f = path.join(d, 'ab', `e${i}.bin`);
        fs.writeFileSync(f, Buffer.alloc(1000));
        fs.utimesSync(f, new Date(1e12 + i * 1e6), new Date(1e12 + i * 1e6));
      }
      expect(pruneCache(d, 2500)).toEqual([2, 2000]);
      expect(fs.readdirSync(path.join(d, 'ab')).sort()).toEqual(['e2.bin', 'e3.bin']);
    } finally {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });
});

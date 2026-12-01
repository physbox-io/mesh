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
import {
  cacheKey,
  diskClothMemo,
  envHash,
  extractEnvVarsFromFiles,
  extractEnvVarsFromSource,
  importClosure,
  newStats,
  pruneCache,
  type CacheStats,
} from './clothDiskCache';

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

  describe('env-var keying', () => {
    function withEnv(overrides: Record<string, string | undefined>, fn: () => void) {
      const prev = new Map<string, string | undefined>();
      for (const k of Object.keys(overrides)) {
        prev.set(k, Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined);
        const next = overrides[k];
        if (next === undefined) delete process.env[k];
        else process.env[k] = next;
      }
      try {
        fn();
      } finally {
        for (const [k, v] of prev) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      }
    }

    it('changes the cache key and causes a cache miss when MESH_*, CLOTH_*, or GARMENT_* env vars change', () => {
      const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-cloth-env-'));
      try {
        const stats = newStats();
        const memo = diskClothMemo(d, stats);
        const args = ['probe-arg', 42] as const;

        withEnv({ MESH_TEST_PROBE: undefined, CLOTH_TEST_PROBE: undefined, GARMENT_TEST_PROBE: undefined }, () => {
          const kBase = cacheKey('clothModel', args);
          expect(kBase).not.toBeNull();

          let calls = 0;
          const v0 = memo('clothModel', args, () => ({ call: ++calls, tag: 'base' }));
          const v0Warm = memo('clothModel', args, () => ({ call: ++calls, tag: 'should-not-run' }));
          expect(v0Warm).toEqual(v0);
          expect(calls).toBe(1);
          expect(stats.hits).toBe(1);
          expect(stats.misses).toBe(1);

          // Setting MESH_* mutates the key immediately in the same process and misses the cache.
          process.env.MESH_TEST_PROBE = 'alpha';
          const kMeshA = cacheKey('clothModel', args);
          expect(kMeshA).not.toBe(kBase);
          const vMeshA = memo('clothModel', args, () => ({ call: ++calls, tag: 'mesh-a' }));
          expect(vMeshA).toEqual({ call: 2, tag: 'mesh-a' });
          expect(stats.misses).toBe(2);

          // Changing MESH_* value produces another distinct key and misses again.
          process.env.MESH_TEST_PROBE = 'beta';
          const kMeshB = cacheKey('clothModel', args);
          expect(kMeshB).not.toBe(kMeshA);
          const vMeshB = memo('clothModel', args, () => ({ call: ++calls, tag: 'mesh-b' }));
          expect(vMeshB).toEqual({ call: 3, tag: 'mesh-b' });
          expect(stats.misses).toBe(3);

          // Changing CLOTH_* and GARMENT_* also produce distinct keys.
          process.env.CLOTH_TEST_PROBE = '1';
          const kCloth = cacheKey('clothModel', args);
          expect(kCloth).not.toBe(kMeshB);

          process.env.GARMENT_TEST_PROBE = '2';
          const kGarment = cacheKey('clothModel', args);
          expect(kGarment).not.toBe(kCloth);

          // Restoring previous env hits the previously cached entry.
          delete process.env.CLOTH_TEST_PROBE;
          delete process.env.GARMENT_TEST_PROBE;
          process.env.MESH_TEST_PROBE = 'alpha';
          const vMeshAWarm = memo('clothModel', args, () => ({ call: ++calls, tag: 'stale' }));
          expect(vMeshAWarm).toEqual({ call: 2, tag: 'mesh-a' });
          expect(calls).toBe(3);
          expect(stats.hits).toBe(2);
        });
      } finally {
        fs.rmSync(d, { recursive: true, force: true });
      }
    });

    it('distinguishes unset env vars from empty string', () => {
      const args = ['empty-vs-unset'] as const;
      const kUnset = cacheKey('clothModel', args, {});
      const kUndefined = cacheKey('clothModel', args, { MESH_EMPTY_TEST: undefined });
      const kEmpty = cacheKey('clothModel', args, { MESH_EMPTY_TEST: '' });
      const kNonEmpty = cacheKey('clothModel', args, { MESH_EMPTY_TEST: '0' });

      expect(kUnset).toBe(kUndefined);
      expect(kEmpty).not.toBe(kUnset);
      expect(kNonEmpty).not.toBe(kEmpty);
      expect(kNonEmpty).not.toBe(kUnset);

      // Also verify for explicitly referenced env vars.
      const hRefUnset = envHash(['CUSTOM_FLAG'], {});
      const hRefEmpty = envHash(['CUSTOM_FLAG'], { CUSTOM_FLAG: '' });
      const hRefSet = envHash(['CUSTOM_FLAG'], { CUSTOM_FLAG: '1' });
      expect(hRefEmpty).not.toBe(hRefUnset);
      expect(hRefSet).not.toBe(hRefEmpty);
    });

    it('ignores cache-control env vars', () => {
      const args = ['cache-control'] as const;
      const kBase = cacheKey('clothModel', args, {});
      const kWithControls = cacheKey('clothModel', args, {
        MESH_CLOTH_CACHE: '0',
        MESH_CLOTH_CACHE_DIR: '/tmp/other-cache',
        MESH_CLOTH_CACHE_MB: '512',
        MESH_CLOTH_CACHE_REPORT: '1',
      });
      expect(kWithControls).toBe(kBase);
    });

    it('ignores unrelated env vars', () => {
      const args = ['unrelated'] as const;
      const kBase = cacheKey('clothModel', args, {});
      const kUnrelated = cacheKey('clothModel', args, {
        UNRELATED_TEST_VAR_XYZ: 'hello',
        ANOTHER_RANDOM_ENV: 'world',
      });
      expect(kUnrelated).toBe(kBase);
    });

    it('extracts process.env references from source files in an import closure and hashes them', () => {
      const sample = [
        'const a = process.env.FOO_VAR;',
        'const b = process.env?.OPT_VAR;',
        "const c = process.env['BAR_VAR'];",
        'const d = process.env["BAZ_VAR"];',
        "const e = process.env?.['QUX_VAR'];",
        'const { DESTRUCT_A, DESTRUCT_B = "1", DESTRUCT_C: alias, ...rest } = process.env;',
      ].join('\n');
      expect(extractEnvVarsFromSource(sample)).toEqual([
        'BAR_VAR',
        'BAZ_VAR',
        'DESTRUCT_A',
        'DESTRUCT_B',
        'DESTRUCT_C',
        'FOO_VAR',
        'OPT_VAR',
        'QUX_VAR',
      ]);

      // Temp fixture with a 2-file import closure to verify end-to-end extraction + envHash sensitivity.
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-cloth-env-closure-'));
      try {
        const entryFile = path.join(tmp, 'entry.ts');
        const depFile = path.join(tmp, 'dep.ts');
        fs.writeFileSync(depFile, "export const b = process.env['DEP_BAR'];\n");
        fs.writeFileSync(entryFile, "import { b } from './dep';\nexport const a = process.env.ENTRY_FOO || b;\n");

        const closure = importClosure(entryFile);
        expect(closure).toContain(entryFile);
        expect(closure).toContain(depFile);

        const extracted = extractEnvVarsFromFiles(closure);
        expect(extracted).toEqual(['DEP_BAR', 'ENTRY_FOO']);

        const hBase = envHash(extracted, {});
        const hFoo = envHash(extracted, { ENTRY_FOO: '1' });
        const hBar = envHash(extracted, { DEP_BAR: '2' });
        const hUnrelated = envHash(extracted, { UNRELATED_TEST_VAR_XYZ: '3' });

        expect(hFoo).not.toBe(hBase);
        expect(hBar).not.toBe(hBase);
        expect(hBar).not.toBe(hFoo);
        expect(hUnrelated).toBe(hBase);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });
  });
});

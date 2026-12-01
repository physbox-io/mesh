// Fabric surface look as data: built-in defaults (sheer transmission, velvet/corduroy/fleece pile),
// scene fabric look overrides & validation, MCP round-trip, and Three.js material application.

import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import type { ClothMaterialName, SceneFabric } from '../src/types/cloth';
import type { SceneGraph } from '../src/types/scene';
import { CLOTH_MATERIALS } from '../src/utils/cloth/clothMesh';
import {
  BUILT_IN_FABRIC_LOOK,
  FABRIC_LOOK_LIMITS,
  fabricLook,
  fabricTable,
  normalizeSceneFabric,
  resolveBaseFabricLook,
  resolveFabricLook,
  resolveSceneFabric,
} from '../src/utils/cloth/clothFabrics';
import { applyFabricLook, sparkleRoughnessTexture } from '../src/components/scene/clothFaceMaterial';
import { fabricCommands } from '../src/hooks/mcp/fabricCommands';
import { useStore } from '../src/store/useStore';
import { graphFromMcp, graphToMcp } from '../src/utils/sceneUnits';

describe('built-in fabric look defaults', () => {
  it('every built-in fabric resolves all 7 look properties in [0, 1]', () => {
    const keys = Object.keys(FABRIC_LOOK_LIMITS) as (keyof typeof FABRIC_LOOK_LIMITS)[];
    for (const name of Object.keys(CLOTH_MATERIALS) as ClothMaterialName[]) {
      expect(BUILT_IN_FABRIC_LOOK[name], name).toBeDefined();
      const look = resolveFabricLook(name);
      for (const k of keys) {
        expect(Number.isFinite(look[k]), `${name}.${k}`).toBe(true);
        expect(look[k], `${name}.${k}`).toBeGreaterThanOrEqual(0);
        expect(look[k], `${name}.${k}`).toBeLessThanOrEqual(1);
      }
    }
  });

  it('gives sheer fabrics transmission and piled fabrics pile while preserving existing roughness/clearcoat/sheen', () => {
    for (const sheer of ['chiffon', 'organza', 'tulle'] as const) {
      expect(resolveFabricLook(sheer).transmission, sheer).toBeGreaterThan(0.4);
    }
    for (const piled of ['velvet', 'corduroy', 'fleece', 'flannel'] as const) {
      expect(resolveFabricLook(piled).pile, piled).toBeGreaterThan(0.3);
    }
    expect(resolveFabricLook('leather')).toMatchObject({ roughness: 0.45, clearcoat: 0.5, metalness: 0, sparkle: 0, transmission: 0, pile: 0 });
    expect(resolveFabricLook('satin')).toMatchObject({ roughness: 0.15, clearcoat: 0.2, sheen: 0.7 });
    expect(resolveFabricLook('velvet')).toMatchObject({ roughness: 1, sheen: 1 });
  });
});

describe('scene fabric look resolution and validation', () => {
  const LAME: SceneFabric = {
    name: 'gold lame',
    base: 'satin',
    look: { metalness: 0.9, sparkle: 0.65, roughness: 0.22 },
  };

  it('resolves custom scene fabric look from base + overrides (array and FabricTable)', () => {
    const fromArr = resolveFabricLook('gold lame', [LAME]);
    expect(fromArr).toEqual({
      roughness: 0.22,
      clearcoat: 0.2, // inherited from satin
      sheen: 0.7, // inherited from satin
      metalness: 0.9,
      sparkle: 0.65,
      transmission: 0,
      pile: 0,
    });
    const table = fabricTable([LAME]);
    expect(resolveFabricLook('gold lame', table)).toEqual(fromArr);
    expect(resolveSceneFabric(LAME).look).toEqual(fromArr);
    // Weave base still comes from base
    expect(fabricLook('gold lame', [LAME])).toBe('satin');
    // Unknown fabric falls back to jersey
    expect(resolveFabricLook('nonexistent', [LAME])).toEqual(resolveBaseFabricLook('jersey'));
  });

  it('validates look properties in normalizeSceneFabric, supports inheritance and null-clearing', () => {
    const ok = normalizeSceneFabric({
      name: 'sequin chiffon',
      base: 'chiffon',
      look: { sparkle: 0.85, transmission: 0.4, metalness: 0.3, pile: 0 },
    });
    expect(ok).toEqual({
      fabric: {
        name: 'sequin chiffon',
        base: 'chiffon',
        look: { sparkle: 0.85, transmission: 0.4, metalness: 0.3, pile: 0 },
      },
    });

    // Inherit look from another scene fabric
    const child = normalizeSceneFabric({ name: 'sheer lame', base: 'gold lame', look: { transmission: 0.5 } }, [LAME]);
    expect(child).toEqual({
      fabric: {
        name: 'sheer lame',
        base: 'satin',
        look: { metalness: 0.9, sparkle: 0.65, roughness: 0.22, transmission: 0.5 },
      },
    });

    // Partial update keeps untouched look fields and null clears a field
    const updated = normalizeSceneFabric({ name: 'gold lame', look: { sparkle: null, pile: 0.2 } }, [LAME]);
    expect(updated).toEqual({
      fabric: {
        name: 'gold lame',
        base: 'satin',
        look: { metalness: 0.9, roughness: 0.22, pile: 0.2 },
      },
    });

    // Invalid look shapes & values
    expect(normalizeSceneFabric({ name: 'bad1', base: 'woven', look: 'shiny' })).toMatchObject({ error: expect.stringContaining('look is an object') });
    expect(normalizeSceneFabric({ name: 'bad2', base: 'woven', look: [] })).toMatchObject({ error: expect.stringContaining('look is an object') });
    expect(normalizeSceneFabric({ name: 'bad3', base: 'woven', look: { gloss: 0.5 } })).toMatchObject({ error: expect.stringContaining('not a look property') });
    expect(normalizeSceneFabric({ name: 'bad4', base: 'woven', look: { metalness: 1.5 } })).toMatchObject({ error: expect.stringContaining('look.metalness') });
    expect(normalizeSceneFabric({ name: 'bad5', base: 'woven', look: { transmission: -0.1 } })).toMatchObject({ error: expect.stringContaining('look.transmission') });
    expect(normalizeSceneFabric({ name: 'bad6', base: 'woven', look: { sparkle: Number.NaN } })).toMatchObject({ error: expect.stringContaining('look.sparkle') });
    expect(normalizeSceneFabric({ name: 'bad7', base: 'woven', look: { pile: 'fluffy' } })).toMatchObject({ error: expect.stringContaining('look.pile') });
  });
});

describe('MCP and scene unit round-trip with look', () => {
  it('preserves look through graphToMcp / graphFromMcp and round-trips through LIST_FABRICS / SET_FABRIC', async () => {
    const metallic: SceneFabric = { name: 'silver lurex', base: 'jersey', look: { metalness: 0.8, sparkle: 0.5 } };
    const g = { nodes: [], fabrics: [metallic] } as SceneGraph;
    const mcp = graphToMcp(g);
    expect(mcp.fabrics![0].look).toEqual({ metalness: 0.8, sparkle: 0.5 });
    expect(graphFromMcp(mcp).fabrics![0].look).toEqual({ metalness: 0.8, sparkle: 0.5 });

    useStore.setState({ sceneGraph: { ...useStore.getState().sceneGraph, nodes: [], fabrics: [] } });
    const ctx = { store: useStore.getState(), toId: (v: unknown) => v } as never;

    const setRes = (await fabricCommands.SET_FABRIC({
      name: 'silver lurex',
      base: 'jersey',
      look: { metalness: 0.8, sparkle: 0.5 },
    }, ctx)) as { ok: boolean; fabric: { look: Record<string, number>; resolved: { look: Record<string, number> } } };
    expect(setRes.ok).toBe(true);
    expect(setRes.fabric.look).toEqual({ metalness: 0.8, sparkle: 0.5 });
    expect(setRes.fabric.resolved.look).toMatchObject({ roughness: 0.95, sheen: 0.3, metalness: 0.8, sparkle: 0.5 });

    const listRes = (await fabricCommands.LIST_FABRICS({}, { store: useStore.getState(), toId: (v: unknown) => v } as never)) as {
      builtIn: { name: string; look: Record<string, number> }[];
      scene: { name: string; look?: Record<string, number>; resolved: { look: Record<string, number> } }[];
    };
    expect(listRes.builtIn.find((f) => f.name === 'chiffon')!.look.transmission).toBeGreaterThan(0.4);
    expect(listRes.builtIn.find((f) => f.name === 'velvet')!.look.pile).toBeGreaterThan(0.7);
    expect(listRes.scene.find((f) => f.name === 'silver lurex')!.resolved.look.metalness).toBe(0.8);

    const badRes = (await fabricCommands.SET_FABRIC({ name: 'bad', base: 'satin', look: { sparkle: 2 } }, ctx)) as { ok: boolean; error: string };
    expect(badRes.ok).toBe(false);
    expect(badRes.error).toContain('look.sparkle');
  });
});

describe('clothFaceMaterial look application and sparkle texture', () => {
  it('generates a deterministic cached sparkle DataTexture with micro-glints', () => {
    const low = sparkleRoughnessTexture(0.2);
    const high = sparkleRoughnessTexture(0.95);
    expect(sparkleRoughnessTexture(0.95)).toBe(high);
    expect(low.image.width).toBe(128);
    expect(low.image.height).toBe(128);
    expect(low.channel).toBe(1);

    const dataHigh = high.image.data as Uint8Array;
    const dataLow = low.image.data as Uint8Array;
    let minHigh = 255, maxHigh = 0, glintCount = 0;
    for (let i = 0; i < dataHigh.length; i += 4) {
      const v = dataHigh[i];
      if (v < minHigh) minHigh = v;
      if (v > maxHigh) maxHigh = v;
      if (v < 255) glintCount++;
    }
    let minLow = 255;
    for (let i = 0; i < dataLow.length; i += 4) if (dataLow[i] < minLow) minLow = dataLow[i];

    expect(maxHigh).toBe(255);
    expect(glintCount).toBeGreaterThan(0);
    expect(glintCount).toBeLessThan(128 * 128 * 0.5);
    expect(minHigh).toBeLessThan(minLow);
  });

  it('applies metalness, transmission, pile and sparkle in place without breaking alpha/transparency', () => {
    const mat = new THREE.MeshPhysicalMaterial({ transparent: true, opacity: 0.6, depthWrite: false });
    applyFabricLook(mat, { roughness: 0.3, clearcoat: 0.1, sheen: 0.2, metalness: 0.85, sparkle: 0.7, transmission: 0.5, pile: 0.8 }, true);

    expect(mat.metalness).toBeCloseTo(0.85, 6);
    expect(mat.transmission).toBeCloseTo(0.5, 6);
    expect(mat.ior).toBeCloseTo(1.45, 6);
    expect(mat.thickness).toBeCloseTo(0.002, 6);
    expect(mat.sheen).toBeCloseTo(0.8, 6); // boosted by pile
    expect(mat.sheenRoughness).toBeCloseTo(0.45, 6);
    expect(mat.roughnessMap).toBe(sparkleRoughnessTexture(0.7));
    expect(mat.iridescence).toBeGreaterThan(0.4);
    expect(mat.clearcoat).toBeGreaterThanOrEqual(0.35);
    expect(mat.normalScale.x).toBeGreaterThan(0.9);
    // Alpha/opacity untouched
    expect(mat.transparent).toBe(true);
    expect(mat.opacity).toBeCloseTo(0.6, 6);
    expect(mat.depthWrite).toBe(false);

    // Clearing sparkle & transmission updates cleanly in place
    applyFabricLook(mat, { roughness: 0.85, clearcoat: 0, sheen: 0, metalness: 0, sparkle: 0, transmission: 0, pile: 0 }, true);
    expect(mat.roughnessMap).toBeNull();
    expect(mat.transmission).toBe(0);
    expect(mat.thickness).toBe(0);
    expect(mat.iridescence).toBe(0);
    expect(mat.metalness).toBe(0);
    mat.dispose();
  });
});

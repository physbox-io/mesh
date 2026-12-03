// Fabrics of the scene's own (SceneGraph.fabrics): defined and checked, named
// by any cloth or piece, their numbers reaching the model, their names the
// pattern and yardage, round-tripped by save and load and over MCP in mm.

import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import type { SceneGraph, SceneNode } from '../src/types/scene';
import type { SceneFabric } from '../src/types/cloth';
import { CLOTH_MATERIALS } from '../src/utils/cloth/clothMesh';
import {
  fabricLook, fabricOptions, fabricTable, fabricUsers, normalizeSceneFabric, normalizeSceneFabrics, resolveSceneFabric, withSceneFabrics,
} from '../src/utils/cloth/clothFabrics';
import { clothSpecProblems } from '../src/utils/cloth/clothValidate';
import { clothInputs } from '../src/utils/cloth/clothInputs';
import { bodyFormNode, garmentNode } from '../src/utils/cloth/clothNodes';
import { clothModel } from '../src/utils/cloth/clothModel';
import { cutLayoutSvg, fabricLayouts, patternLayoutOptions } from '../src/utils/cloth/patternExport';
import { patternSvg, type PatternPiece } from '../src/utils/cloth/patternSvg';
import { graphFromMcp, graphToMcp } from '../src/utils/sceneUnits';
import { fillBodyDefaults } from '../src/hooks/mcp/bodyDefaults';
import { fabricCommands } from '../src/hooks/mcp/fabricCommands';
import { useStore } from '../src/store/useStore';
import { rememberCloudOnlyPreset } from '../src/utils/userPresets';
import { cloneSceneGraph } from '../src/store/sceneClone';
import { exportGradedPattern } from '../src/utils/cloth/patternGrading';
import { gradeSizes } from '../src/utils/cloth/bodyFormSize';
import { detachOnNode, planDarts } from '../src/utils/cloth/garmentDetachNode';
import { hang, hungSheet } from './fabricHang';

const LINEN: SceneFabric = { name: 'heavy linen', base: 'linen', overrides: { arealDensity: 0.3, thickness: 0.0006 } };
const form = bodyFormNode('form', 'form', {});

describe('defining a fabric', () => {
  it('takes a name of its own, a base that is a fabric, and numbers in range', () => {
    expect('error' in normalizeSceneFabric({ name: 'linen', base: 'woven' })).toBe(true);
    expect('error' in normalizeSceneFabric({ name: 'x' })).toBe(true);
    expect(normalizeSceneFabric({ name: 'x', base: 'hessian' })).toMatchObject({ error: expect.stringContaining('cottonPoplin') });
    expect(normalizeSceneFabric({ name: 'x', base: 'woven', overrides: { give: 3 } })).toMatchObject({ error: expect.stringContaining('give') });
    expect(normalizeSceneFabric({ name: 'x', base: 'woven', overrides: { colour: 1 } })).toMatchObject({ error: expect.stringContaining('not a fabric number') });
    expect(normalizeSceneFabric({ name: '  heavy linen ', base: 'linen', overrides: { arealDensity: 0.3, thickness: 0.0006 } })).toEqual({ fabric: LINEN });
  });

  it('built on one of the scene\'s own, it is that one\'s base with both sets of numbers; an update keeps what it does not change', () => {
    const r = normalizeSceneFabric({ name: 'waxed linen', base: 'heavy linen', overrides: { friction: 0.9 } }, [LINEN]);
    expect(r).toEqual({ fabric: { name: 'waxed linen', base: 'linen', overrides: { arealDensity: 0.3, thickness: 0.0006, friction: 0.9 } } });
    const u = normalizeSceneFabric({ name: 'heavy linen', overrides: { give: 0.05, thickness: null } }, [LINEN]);
    expect(u).toEqual({ fabric: { name: 'heavy linen', base: 'linen', overrides: { arealDensity: 0.3, give: 0.05 } } });
    expect('error' in normalizeSceneFabrics([LINEN, LINEN])).toBe(true);
  });

  it('resolves to its base\'s numbers changed, and looks like its base', () => {
    const m = resolveSceneFabric(LINEN);
    expect(m.arealDensity).toBe(0.3);
    expect(m.young).toBe(CLOTH_MATERIALS.linen.young);
    expect(fabricLook('heavy linen', [LINEN])).toBe('linen');
    expect(fabricOptions([LINEN])[0]).toEqual({ group: 'This scene', options: [{ id: 'heavy linen', label: 'heavy linen' }] });
  });
});

describe('a cloth naming one', () => {
  it('passes the closed-list check only where the scene defines it', () => {
    const spec = { garment: { garment: 'tshirt', material: 'heavy linen', pieceFabrics: [{ piece: 'sleeve', material: 'heavy linen' }] } };
    expect(clothSpecProblems(spec).join(' ')).toContain("'heavy linen'".replace(/'/g, '"'));
    expect(clothSpecProblems(spec, 'cloth', ['heavy linen'])).toEqual([]);
    expect(clothSpecProblems({ ...spec, sceneFabrics: fabricTable([LINEN]) })).toEqual([]);
    // Over MCP: refused by name until the scene has it.
    const raw = { name: 'tee', cloth: { garment: { garment: 'tshirt', fitTo: 'form', material: 'heavy linen' } }, geoms: [], joints: [] };
    expect(() => fillBodyDefaults(structuredClone(raw) as never, null, new Map())).toThrow(/heavy linen/);
    expect(() => fillBodyDefaults(structuredClone(raw) as never, null, new Map(), ['heavy linen'])).not.toThrow();
  });

  it('is built with it: only the fabrics it names are filled in, and its key changes when one of them does', () => {
    const tee = garmentNode('tee', 'tee', { garment: 'tshirt', material: 'heavy linen' }, form);
    const other: SceneFabric = { name: 'unused', base: 'satin' };
    const [a] = clothInputs([form, tee], [LINEN, other]);
    expect(Object.keys(a.node.cloth!.sceneFabrics!)).toEqual(['heavy linen']);
    const [b] = clothInputs([form, tee], [LINEN, { ...other, overrides: { give: 0.2 } }]);
    expect(b.exact).toBe(a.exact);
    const [c] = clothInputs([form, tee], [{ ...LINEN, overrides: { arealDensity: 0.4 } }, other]);
    expect(c.exact).not.toBe(a.exact);
    // Never stored on the node itself.
    expect(tee.cloth!.sceneFabrics).toBeUndefined();
    expect(fabricUsers([form, tee], 'heavy linen')).toEqual(['tee']);
  });

  it('weighs what the fabric weighs, and its pieces carry its name to the pattern and the yardage', () => {
    const tee = garmentNode('tee', 'tee', { garment: 'tshirt', material: 'woven', pieceFabrics: [{ piece: 'sleeve', material: 'heavy linen' }] }, form);
    const m = clothModel(withSceneFabrics(tee, [LINEN]), new THREE.Matrix4(), [form, tee]);
    const sleeves = m.groups.filter((g) => /sleeve/.test(g.name));
    expect(sleeves.length).toBeGreaterThan(0);
    expect(sleeves.every((g) => g.material === 'heavy linen')).toBe(true);
    expect(m.groups.filter((g) => /front|back/.test(g.name)).every((g) => g.material === 'woven')).toBe(true);
    const pieces: PatternPiece[] = m.groups.filter((g) => g.flat).map((g) => ({ name: g.name.split('__')[1], ...g.flat!, garment: 'tee', fabric: g.material }));
    const layouts = fabricLayouts(pieces, patternLayoutOptions(), 1500);
    expect(layouts.map((l) => l.fabric).sort()).toEqual(['heavy linen', 'woven']);
    // On the pattern and the cut layout by name: the scene's own as it is, a built-in one by its label.
    const sheet = patternSvg(pieces.map((p) => ({ ...p, fabric: p.fabric === 'woven' ? 'cottonPoplin' : p.fabric })));
    expect(sheet).toContain('heavy linen');
    expect(sheet).toContain('Cotton poplin');
    expect(cutLayoutSvg(pieces, layouts, 'tee', patternLayoutOptions()).svg).toMatch(/heavy linen: 150 cm wide, buy/);
    // A name with any character in it, a bar included.
    const odd = fabricLayouts(pieces.map((p) => ({ ...p, fabric: 'a|b' })), patternLayoutOptions(), 1500, true);
    expect(odd.every((l) => l.fabric === 'a|b')).toBe(true);
    // As a whole garment of it: heavier than the bare linen.
    const all = garmentNode('t2', 't2', { garment: 'tshirt', material: 'heavy linen' }, form);
    const bare = garmentNode('t3', 't3', { garment: 'tshirt', material: 'linen' }, form);
    const mass = (n: SceneNode) => clothModel(withSceneFabrics(n, [LINEN]), new THREE.Matrix4(), [form, n]).invMass.reduce((s, w) => s + (w > 0 ? 1 / w : 0), 0);
    expect(mass(all) / mass(bare)).toBeCloseTo(0.3 / 0.185, 1);
  }, 240_000);

  it("its give and ease decide the plan's darts the editor and MCP detach", async () => {
    const jacket = garmentNode('j', 'j', { garment: 'jacket', material: 'heavy linen', trims: [] }, form);
    const stretchy: SceneFabric = { ...LINEN, overrides: { ...LINEN.overrides, give: 0.3 } };
    expect(planDarts(jacket, [form, jacket], [LINEN]).some((n) => /^cap/.test(n))).toBe(true);
    expect(planDarts(jacket, [form, jacket], [stretchy]).some((n) => /^cap/.test(n))).toBe(false);
    expect((await detachOnNode(jacket, [form, jacket], 'darts', [LINEN])).pieces.some((n) => /^cap/.test(n))).toBe(true);
  });

  it('is graded across sizes in it, its name on every size', async () => {
    const tee = garmentNode('tee', 'tee', { garment: 'tshirt', material: 'heavy linen' }, form);
    const { sizes } = gradeSizes('UK 10-12');
    const res = await exportGradedPattern([tee], [form, tee], sizes, { seamAllowanceMm: 10, fabrics: [LINEN] });
    if (!res.ok) throw new Error(`${res.error} ${res.warnings.join('; ')}`);
    expect(res.sizes).toEqual(['UK 10', 'UK 12']);
    for (const f of res.perSize) expect(f.svg).toContain('heavy linen');
  }, 240_000);

  it('hangs and settles, even at the far ends of what may be set', async () => {
    for (const f of [LINEN, { name: 'extreme', base: 'chiffon', overrides: { young: 1e10, thickness: 2e-5, arealDensity: 0.005, bendFactor: 100 } } as SceneFabric]) {
      const h = await hang(withSceneFabrics(hungSheet(f.name), [f]));
      expect(h.finite, f.name).toBe(true);
      expect(h.wide, f.name).toBeLessThan(0.7);
      expect(h.lo, f.name).toBeGreaterThan(0.5);
      expect(h.speed, f.name).toBeLessThan(0.02);
    }
  }, 240_000);
});

describe('the scene keeps them', () => {
  it('over MCP in millimetres, both ways', () => {
    const g = { nodes: [], fabrics: [LINEN] } as SceneGraph;
    const mcp = graphToMcp(g);
    expect(mcp.fabrics![0].overrides!.thickness).toBeCloseTo(0.6, 9);
    expect(mcp.fabrics![0].overrides!.arealDensity).toBe(0.3);
    expect(graphFromMcp(mcp).fabrics![0].overrides!.thickness).toBeCloseTo(0.0006, 12);
  });

  it('through a save and a load, a copy, and undo', async () => {
    const tee = garmentNode('tee', 'tee', { garment: 'tshirt', material: 'heavy linen' }, form);
    const graph = { nodes: [form, tee], fabrics: [LINEN] } as SceneGraph;
    expect(cloneSceneGraph(graph).fabrics).toEqual([LINEN]);
    expect(cloneSceneGraph(graph).fabrics).not.toBe(graph.fabrics);
    rememberCloudOnlyPreset('fabric round trip', JSON.parse(JSON.stringify(graph)));
    useStore.getState().loadPreset('user:fabric round trip');
    expect(useStore.getState().sceneGraph.fabrics).toEqual([LINEN]);
    useStore.getState().setSceneFabric({ name: 'second', base: 'satin' });
    expect(useStore.getState().sceneGraph.fabrics?.map((f) => f.name)).toEqual(['heavy linen', 'second']);
    useStore.getState().undo();
    expect(useStore.getState().sceneGraph.fabrics).toEqual([LINEN]);
  });

  it('MCP lists every fabric with its numbers, defines and changes one, and will not remove one in use', async () => {
    const tee = garmentNode('tee', 'tee', { garment: 'tshirt', material: 'heavy linen' }, form);
    useStore.setState({ sceneGraph: { ...useStore.getState().sceneGraph, nodes: [form, tee], fabrics: [LINEN] } });
    const ctx = { store: useStore.getState(), toId: (v: unknown) => v } as never;
    const list = (await fabricCommands.LIST_FABRICS({}, ctx)) as { builtIn: { name: string; thickness: number; capEase: number }[]; scene: { name: string; usedBy: string[]; overrides: { thickness: number } }[] };
    expect(list.builtIn.length).toBe(Object.keys(CLOTH_MATERIALS).length);
    expect(list.builtIn.find((f) => f.name === 'woolMelton')!.thickness).toBeCloseTo(2.5, 6);
    expect(list.scene[0]).toMatchObject({ name: 'heavy linen', usedBy: ['tee'] });
    expect(list.scene[0].overrides.thickness).toBeCloseTo(0.6, 9);
    const set = (await fabricCommands.SET_FABRIC({ name: 'stiff linen', base: 'heavy linen', overrides: { thickness: 0.9 } }, ctx)) as { ok: boolean; fabric: { base: string; resolved: { thickness: number; arealDensity: number } } };
    expect(set.ok).toBe(true);
    expect(set.fabric.base).toBe('linen');
    expect(set.fabric.resolved.thickness).toBeCloseTo(0.9, 9);
    expect(set.fabric.resolved.arealDensity).toBe(0.3);
    expect(useStore.getState().sceneGraph.fabrics!.find((f) => f.name === 'stiff linen')!.overrides!.thickness).toBeCloseTo(0.0009, 12);
    const bad = (await fabricCommands.SET_FABRIC({ name: 'x', base: 'woven', overrides: { give: 2 } }, ctx)) as { ok: boolean; error: string };
    expect(bad.ok).toBe(false);
    const inUse = (await fabricCommands.SET_FABRIC({ name: 'heavy linen', remove: true }, ctx)) as { ok: boolean; error: string };
    expect(inUse.ok).toBe(false);
    expect(inUse.error).toContain('tee');
    const gone = (await fabricCommands.SET_FABRIC({ name: 'stiff linen', remove: true }, ctx)) as { ok: boolean };
    expect(gone.ok).toBe(true);
    expect(useStore.getState().sceneGraph.fabrics!.map((f) => f.name)).toEqual(['heavy linen']);
  });
});

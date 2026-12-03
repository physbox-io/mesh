// physics_update_scene took millimetres for bodies, geoms and joints while
// physics_get_scene (and get_object, get_objects, get_state) still gave
// metres, so reading a scene and writing it back shrank every body 1000×.
// Every length of a body, geom, joint and scene now crosses every interface
// (MCP and the in-app copilot) in millimetres, both ways, by one table per type
// (utils/sceneUnits.ts); the scene still stores metres.

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  if (typeof globalThis.navigator === 'undefined') {
    Object.defineProperty(globalThis, 'navigator', { value: { hardwareConcurrency: 4 }, configurable: true });
  }
});

import type { SceneGraph, SceneNode } from '../src/types/scene';
import {
  GEOM_UNITS, GRAPH_UNITS, JOINT_UNITS, NODE_UNITS, graphFromMcp, graphToMcp, nodeFromMcp, nodeToMcp,
} from '../src/utils/sceneUnits';
import type { UnitNode } from '../src/utils/unitTable';
import { fillBodyDefaults } from '../src/hooks/mcp/bodyDefaults';
import { objectCommands } from '../src/hooks/mcp/objectCommands';
import { viewCommands } from '../src/hooks/mcp/viewCommands';
import { useStore } from '../src/store/useStore';
import { PRESETS } from '../src/presets/presetScenes';
import { fabricNamesOf } from '../src/utils/cloth/clothFabrics';
import { stateNode, objectReply } from '../src/utils/objectReply';
import { frameToMcp } from '../src/utils/historyUnits';
import { mergeAndNormalizeNodes, serializeNodesCompact } from '../src/utils/sceneNodes';

type Table = Record<string, UnitNode>;
const LEN_MM = 123.5;
const UNITLESS = 0.37;

/** One value for every field a table names: each length LEN_MM, each unit-less field UNITLESS; as given in mm and as stored. */
function sample(table: Table, depth = 0): { mm: Record<string, unknown>; m: Record<string, unknown>; lengths: number } {
  const mm: Record<string, unknown> = {}, m: Record<string, unknown> = {};
  let lengths = 0;
  for (const [key, node] of Object.entries(table)) {
    if (node === 'len') { mm[key] = LEN_MM; m[key] = LEN_MM / 1000; lengths++; continue; }
    if (node === 'lenText') { mm[key] = `${LEN_MM} 1`; m[key] = `${LEN_MM / 1000} 0.001`; lengths += 2; continue; }
    if (typeof node === 'string') { mm[key] = UNITLESS; m[key] = UNITLESS; continue; }
    if ('when' in node) continue; // sampled by the cases below
    if ('mm' in node) { mm[node.mm] = LEN_MM; m[key] = LEN_MM / 1000; lengths++; continue; }
    if ('columns' in node) {
      const row = (f: (x: number) => number) => Array.from({ length: 6 }, (_, i) => (node.columns.includes(i) ? f(LEN_MM) : UNITLESS));
      mm[key] = row((x) => x); m[key] = row((x) => x / 1000); lengths += node.columns.length;
      continue;
    }
    if ('each' in node) {
      if (depth > 1) continue;
      const s = sample({ k: node.each } as Table, depth + 1);
      mm[key] = { a: s.mm.k }; m[key] = { a: s.m.k }; lengths += s.lengths;
      continue;
    }
    if (depth > 1) continue; // a node's children are nodes; one level shows the table is followed
    const s = sample(node.table() as Table, depth + 1);
    mm[key] = [s.mm]; m[key] = [s.m]; lengths += s.lengths;
  }
  return { mm, m, lengths };
}

/** Equal, or the double beside it (some computed metres have no exact millimetres); a femtometre either way of zero. */
function same(a: unknown, b: unknown, at: string, count: { numbers: number; inexact: number }): void {
  if (typeof b === 'number') {
    count.numbers++;
    expect(typeof a, at).toBe('number');
    if (a !== b) { count.inexact++; expect(Math.abs((a as number) - b), at).toBeLessThanOrEqual(Math.max(Number.EPSILON * Math.abs(b), 1e-15)); }
    return;
  }
  if (Array.isArray(b)) { expect(Array.isArray(a) && a.length === b.length, at).toBe(true); b.forEach((x, i) => same((a as unknown[])[i], x, `${at}[${i}]`, count)); return; }
  if (b && typeof b === 'object') {
    expect(Object.keys(a as object).sort(), at).toEqual(Object.keys(b).sort());
    for (const [k, x] of Object.entries(b)) same((a as Record<string, unknown>)[k], x, `${at}.${k}`, count);
    return;
  }
  expect(a, at).toBe(b);
}

describe('scene units at the MCP boundary', () => {
  it('converts every length the tables name, mm in to metres stored and back to the same mm', () => {
    for (const table of [NODE_UNITS, GEOM_UNITS, JOINT_UNITS, GRAPH_UNITS] as unknown as Table[]) {
      const { mm, m, lengths } = sample(table);
      expect(lengths).toBeGreaterThan(0);
      const conv = (f: (x: unknown) => unknown) => f(mm);
      // Through the node/graph converters, which are the only ones exported for whole structures.
      if (table === (NODE_UNITS as unknown as Table)) {
        expect(conv(nodeFromMcp)).toStrictEqual(m);
        expect(nodeToMcp(m)).toStrictEqual(mm);
      } else if (table === (GRAPH_UNITS as unknown as Table)) {
        expect(conv(graphFromMcp)).toStrictEqual(m);
        expect(graphToMcp(m)).toStrictEqual(mm);
      }
    }
  });

  it('leaves speeds, masses, angles, colours, counts and named-unit fields as they are', () => {
    const node = {
      id: 'a', name: 'a', pos: [10, 20, 30], euler: [0, 90, 0], mass: 2, density: 700, shatterSpread: 1.5,
      geoms: [{ name: 'g', type: 'box', size: [5, 5, 5], rgba: [0.1, 0.2, 0.3, 1], friction: [0.8], solref: [0.02, 1], mass: 0.4, margin: 1 }],
      joints: [
        { name: 'h', type: 'hinge', range: [-90, 90], pos: [0, 0, 5], springref: 45, initialVelocity: [1, 0, 0, 0, 0, 3] },
        { name: 's', type: 'slide', range: [0, 50], springref: 10 },
      ],
      children: [], acousticString: { material: 'steel', diameterMm: 0.5, tensionN: 70 }, windInstrument: { exciter: 'reed', breathKPa: 3, embouchureHz: 400, boreLengthM: 0.6 },
    };
    const s = nodeFromMcp(node) as typeof node;
    expect(s.pos).toEqual([0.01, 0.02, 0.03]);
    expect([s.euler, s.mass, s.density, s.shatterSpread]).toEqual([[0, 90, 0], 2, 700, 1.5]);
    expect(s.geoms[0]).toEqual({ name: 'g', type: 'box', size: [0.005, 0.005, 0.005], rgba: [0.1, 0.2, 0.3, 1], friction: [0.8], solref: [0.02, 1], mass: 0.4, margin: 0.001 });
    expect(s.joints[0]).toEqual({ name: 'h', type: 'hinge', range: [-90, 90], pos: [0, 0, 0.005], springref: 45, initialVelocity: [1, 0, 0, 0, 0, 3] });
    expect(s.joints[1]).toEqual({ name: 's', type: 'slide', range: [0, 0.05], springref: 0.01 });
    expect(s.acousticString).toEqual(node.acousticString);
    expect(s.windInstrument).toEqual(node.windInstrument);
  });

  it('gives metre-named lengths back renamed in mm, and takes the old names as metres', () => {
    const stored = {
      id: 'horn', name: 'horn', pos: [0, 0, 0], children: [], joints: [],
      windInstrument: { exciter: 'brass_lip', breathKPa: 3, embouchureHz: 200, boreLengthM: 1.4, bellRadiusM: 0.06, valveJoints: [{ jointName: 'v1', semitones: 2, strokeM: 0.012 }] },
      geoms: [{ name: 'g', type: 'mesh', size: [1], textures: [{ pattern: 'flutes', options: { pitchMm: 4 }, depthM: -0.0005, borderM: 0.002, seedAt: [0, 0, 0.01] }] }],
    };
    const out = nodeToMcp(stored) as unknown as { windInstrument: unknown; geoms: Array<{ textures: unknown[] }> };
    expect(out.windInstrument).toEqual({ exciter: 'brass_lip', breathKPa: 3, embouchureHz: 200, boreLengthMm: 1400, bellRadiusMm: 60, valveJoints: [{ jointName: 'v1', semitones: 2, strokeMm: 12 }] });
    expect(out.geoms[0].textures[0]).toEqual({ pattern: 'flutes', options: { pitchMm: 4 }, depthMm: -0.5, borderMm: 2, seedAt: [0, 0, 10] });
    expect(JSON.stringify(out)).not.toMatch(/"(boreLengthM|bellRadiusM|strokeM|depthM|borderM)"/);
    expect(nodeFromMcp(out)).toStrictEqual(stored);
    // The old names, in metres, are still taken.
    expect((nodeFromMcp({ windInstrument: { exciter: 'reed', boreLengthM: 0.5 } }) as never as { windInstrument: unknown }).windInstrument).toEqual({ exciter: 'reed', boreLengthM: 0.5 });
  });

  it('classifies pattern options and paint: no metres in either, so they cross as stored', () => {
    const geom = {
      name: 'g', type: 'box', size: [0.01, 0.01, 0.01],
      paint: { res: [700], idx: [1, 2], rgba: [255, 0, 0, 255, 0, 255, 0, 255] },
      textures: [{ pattern: 'text', options: { text: 'A', heightMm: 8, offsetXMm: 2, outline: '0,0 1,1' }, depthM: -0.0004, seedAt: [0, 0, 0.005] }],
    };
    const out = nodeToMcp({ id: 'b', name: 'b', pos: [0, 0, 0], geoms: [geom], joints: [], children: [] }) as unknown as { geoms: typeof geom[] };
    expect(out.geoms[0].paint).toEqual(geom.paint);
    expect(out.geoms[0].textures[0].options).toEqual(geom.textures[0].options);
  });

  it('marks OpenSCAD source: mm when written, metre-era source read back as m', () => {
    const legacy = { id: 'a', name: 'a', pos: [0, 0, 0], scad: 'cube(0.1);', geoms: [], joints: [], children: [] };
    expect((nodeToMcp(legacy) as { scadUnits?: string }).scadUnits).toBe('m');
    expect((nodeFromMcp(nodeToMcp(legacy)) as { scadUnits?: string }).scadUnits).toBe('m');
    expect((nodeFromMcp({ ...legacy, scad: 'cube(100);' }) as { scadUnits?: string }).scadUnits).toBe('mm');
    const b = fillBodyDefaults({ name: 'c', scad: 'cube(10);', pos: [0, 0, 0] } as never);
    expect(b.scadUnits).toBe('mm');
    expect((nodeFromMcp({ id: 'd', name: 'd', pos: [0, 0, 0] }) as { scadUnits?: string }).scadUnits).toBeUndefined();
  });

  it('builds bodies from millimetres the way build_scene, update_scene and add_object fill them', () => {
    const b = fillBodyDefaults({
      name: 'b', pos: [0, 0, 100], width: 40,
      geoms: [{ type: 'mesh', verticesZUp: [0, 0, 0, 10, 0, 0, 0, 10, 0, 0, 0, 10], faces: [0, 2, 1, 0, 1, 3, 0, 3, 2, 1, 2, 3] }, { type: 'plane', size: [500, 500, 10] }],
      joints: [{ type: 'slide', axis: [1, 0, 0], range: [0, 20] }],
    } as never);
    expect(b.pos).toEqual([0, 0, 0.1]);
    expect(b.width).toBe(0.04);
    expect(Math.max(...b.geoms[0].renderVertices!)).toBe(0.01);
    expect(b.geoms[1].size).toEqual([0.5, 0.5, 0.01]);
    expect(b.joints[0].range).toEqual([0, 0.02]);
    // A body-level shape is one geom, converted once.
    const s = fillBodyDefaults({ name: 's', type: 'sphere', size: [25], pos: [0, 0, 25] } as never);
    expect(s.geoms[0].size).toEqual([0.025]);
    const blob = fillBodyDefaults({ name: 'blob', joinMaterial: 'putty', pos: [0, 0, 0] } as never);
    expect(blob.geoms[0].size).toEqual([0.006, 0.006, 0.006]);
  });

  it('gives recorded frames in millimetres: body positions, slide and free joint positions, contact distances', () => {
    const f = frameToMcp({
      time: 1,
      bodies: { a: { pos: [0.1, 0, 0.25], vel: [1, 0, 0], angvel: [0, 0, 2], xfrc_applied: [0, 0, 0, 0, 0, 0] } },
      joints: { s: { pos: 0.012, vel: 0.5, qfrc_applied: 0 }, h: { pos: 1.2, vel: 0.1, qfrc_applied: 0 }, f: { pos: [0.1, 0.2, 0.3, 1, 0, 0, 0], vel: [0, 0, 0, 0, 0, 0], qfrc_applied: 0 } },
      contacts: [{ geom1: 'a', geom2: 'b', dist: -0.0005 }],
    }, { s: 'slide', h: 'hinge', f: 'free' });
    expect(f.bodies!.a).toEqual({ pos: [100, 0, 250], vel: [1, 0, 0], angvel: [0, 0, 2], xfrc_applied: [0, 0, 0, 0, 0, 0] });
    expect(f.joints!.s.pos).toBe(12);
    expect(f.joints!.h.pos).toBe(1.2);
    expect(f.joints!.f.pos).toEqual([100, 200, 300, 1, 0, 0, 0]);
    expect(f.contacts![0].dist).toBe(-0.5);
  });

  const named = Object.entries(PRESETS as Record<string, { scene?: SceneGraph }>).filter(([, p]) => p.scene?.nodes?.length);

  describe('every preset', () => {

    it('comes back from millimetres as it went: what get_scene gives, the tables take back exactly', () => {
      const count = { numbers: 0, inexact: 0 };
      for (const [name, p] of named) {
        const g = p.scene!;
        // Stored metre-era OpenSCAD reads back marked 'm', which is what it already is.
        const unmark = (v: unknown): unknown => Array.isArray(v) ? v.map(unmark)
          : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([k, x]) => !(k === 'scadUnits' && x === 'm')).map(([k, x]) => [k, unmark(x)])) : v;
        same(unmark(graphFromMcp(graphToMcp(g))), g, name, count);
      }
      expect(count.numbers).toBeGreaterThan(10_000);
      expect(count.inexact / count.numbers).toBeLessThan(0.05);
    });

    it('names no body, geom or joint field the tables do not', () => {
      const unknown = new Set<string>();
      const walk = (v: unknown, table: Table, at: string) => {
        if (Array.isArray(v)) { v.forEach((x) => walk(x, table, at)); return; }
        if (!v || typeof v !== 'object') return;
        for (const [k, x] of Object.entries(v)) {
          const node = table[k];
          if (node === undefined) { unknown.add(`${at}.${k}`); continue; }
          const inner = typeof node === 'object' && 'when' in node ? node.then : node;
          if (typeof inner === 'object' && 'table' in inner) walk(x, inner.table() as Table, `${at}.${k}`);
        }
      };
      for (const [, p] of named) walk(p.scene!.nodes, NODE_UNITS as unknown as Table, 'node');
      expect([...unknown]).toEqual([]);
    });
  });

  describe('through the bridge', () => {
    beforeEach(() => {
      (globalThis as unknown as { window: unknown }).window = globalThis;
      useStore.setState({
        recompile: vi.fn().mockResolvedValue(undefined) as never,
        undoStack: [], redoStack: [], tempUndoState: null, lastInteractionType: null,
      });
    });

    it('get_scene, get_object, get_objects and get_state give mm; the store is untouched', async () => {
      const box: SceneNode = {
        id: 'box', name: 'box', type: 'body', pos: [0.1, 0, 0.05],
        geoms: [{ name: 'g', type: 'box', size: [0.02, 0.03, 0.05], pos: [0, 0, 0.01] }],
        joints: [{ name: 'j', type: 'slide', axis: [1, 0, 0], range: [0, 0.04], pos: [0, 0, 0.002] }],
        children: [],
      };
      useStore.getState().updateScene({ nodes: [box], referenceImages: [{ id: 'r', name: 'r', src: '', aspect: 1, plane: 'front', pos: [0, 0, 0.2], width: 0.3, opacity: 0.5, overlay: true }] }, true);
      const scene = await viewCommands.GET_SCENE({} as never, { store: useStore.getState() } as never) as SceneGraph;
      const n = scene.nodes[0];
      expect(n.pos).toEqual([100, 0, 50]);
      expect(n.geoms[0].size).toEqual([20, 30, 50]);
      expect(n.geoms[0].pos).toEqual([0, 0, 10]);
      expect(n.joints[0].range).toEqual([0, 40]);
      expect(n.joints[0].pos).toEqual([0, 0, 2]);
      expect(scene.referenceImages![0].pos).toEqual([0, 0, 200]);
      expect(scene.referenceImages![0].width).toBe(300);
      const obj = await viewCommands.GET_OBJECT({ targetId: 'box' } as never, { store: useStore.getState() } as never) as SceneNode;
      expect(obj.pos).toEqual([100, 0, 50]);
      expect(obj.geoms[0].size).toEqual([20, 30, 50]);
      const objs = await viewCommands.GET_OBJECTS({} as never, { store: useStore.getState() } as never) as SceneNode[];
      expect(objs[0].geoms[0].size).toEqual([20, 30, 50]);
      const names = await viewCommands.GET_OBJECTS({ namesOnly: true } as never, { store: useStore.getState() } as never) as SceneNode[];
      expect(names[0].pos).toEqual([100, 0, 50]);
      const state = await viewCommands.GET_STATE({} as never, { store: useStore.getState() } as never) as { sceneGraph: SceneGraph };
      expect(state.sceneGraph.nodes[0].joints[0].range).toEqual([0, 40]);
      expect(stateNode(box).pos).toEqual([100, 0, 50]);
      expect((objectReply(box) as unknown as SceneNode).geoms[0].size).toEqual([20, 30, 50]);
      const stored = useStore.getState().sceneGraph.nodes[0];
      expect(stored.pos).toEqual([0.1, 0, 0.05]);
      expect(stored.geoms[0].size).toEqual([0.02, 0.03, 0.05]);

      // And update_object takes back what get_object gave.
      const r = await objectCommands.UPDATE_OBJECT({ targetId: 'box', updates: { pos: obj.pos, geoms: [{ name: 'g', size: [40, 30, 50] }] } } as never, { store: useStore.getState() } as never) as { ok: boolean };
      expect(r.ok).toBe(true);
      const after = useStore.getState().sceneGraph.nodes[0];
      expect(after.pos).toEqual([0.1, 0, 0.05]);
      expect(after.geoms[0].size).toEqual([0.04, 0.03, 0.05]);
    });

    it('every preset filled back from what get_scene gives lands as filling it from metres would', async () => {
      // fillBodyDefaults is what update_scene runs on each body. It adds its own
      // defaults, so the check is that a body read and written back is filled
      // exactly as the same body stored: once from mm, once more from mm.
      const count = { numbers: 0, inexact: 0 };
      const failures: string[] = [];
      for (const [name, p] of named) {
        // The scene's own fabrics, as update_scene passes them.
        const fabrics = fabricNamesOf(p.scene!.fabrics);
        for (const node of p.scene!.nodes) {
          let once: SceneNode, twice: SceneNode;
          try {
            once = fillBodyDefaults(nodeToMcp(node) as never, null, undefined, fabrics);
            twice = fillBodyDefaults(nodeToMcp(once) as never, null, undefined, fabrics);
          } catch (err) {
            failures.push(`${name}/${node.id}: ${String(err)}`);
            continue;
          }
          same(twice, once, `${name}/${node.id}`, count);
          // And the lengths the body was stored with are the ones it is filled with.
          same(once.pos, node.pos, `${name}/${node.id}.pos`, count);
          // Every length the stored body had, where filling it does not derive it afresh
          // (a mesh's size and missing vertex arrays are refilled from its vertices, whatever the units).
          const GEOM_LENGTHS = ['size', 'pos', 'fromto', 'vertices', 'renderVertices', 'cutAt', 'cutDepth', 'margin'] as const;
          const lengthsOf = (n: SceneNode, ref: SceneNode): unknown[] => [
            n.pos, n.joints.map((j) => [j.pos, j.range]),
            n.geoms.map((g, i) => GEOM_LENGTHS.filter((k) => ref.geoms[i]?.[k] !== undefined && !(k === 'size' && g.type === 'mesh')).map((k) => g[k])),
            (n.children || []).map((c, i) => lengthsOf(c, ref.children[i])),
          ];
          if (node.geoms?.length && !node.isCurve) same(lengthsOf(once, node), lengthsOf(node, node), `${name}/${node.id} lengths`, count);
        }
      }
      expect(failures).toEqual([]);
      expect(count.numbers).toBeGreaterThan(10_000);
    }, 300_000);
  });
});

describe('the in-app copilot', () => {
  const named = Object.entries(PRESETS as Record<string, { scene?: SceneGraph }>).filter(([, p]) => p.scene?.nodes?.length);

  // AICopilotPanel and usePictureToPart show the copilot nodeToMcp of the scene
  // and run nodeFromMcp on what it writes back, before the merge.
  it('writes every preset back in mm and lands as the same metres would', () => {
    const count = { numbers: 0, inexact: 0 };
    for (const [name, p] of named) {
      const nodes = p.scene!.nodes;
      const viaMm = mergeAndNormalizeNodes(nodes.map(nodeToMcp).map(nodeFromMcp), [], true);
      const direct = mergeAndNormalizeNodes(nodes, [], true);
      // Ids and clashing names are made up at random; compare everything else.
      const noIds = (v: unknown): unknown => Array.isArray(v) ? v.map(noIds)
        : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([k, x]) => k !== 'id' && k !== 'name' && !(k === 'scadUnits' && x === 'm')).map(([k, x]) => [k, noIds(x)])) : v;
      same(noIds(viaMm), noIds(direct), name, count);
    }
    expect(count.numbers).toBeGreaterThan(10_000);
  });

  it('is shown millimetres', () => {
    const box: SceneNode = { id: 'b', name: 'b', type: 'body', pos: [0, 0, 0.05], geoms: [{ name: 'g', type: 'box', size: [0.01, 0.02, 0.03] }], joints: [], children: [] };
    const shown = serializeNodesCompact([box].map(nodeToMcp));
    expect(shown[0].pos).toEqual([0, 0, 50]);
    expect(shown[0].geoms![0].size).toEqual([10, 20, 30]);
  });
});

describe('docs promise no metre lengths', () => {
  // OpenSCAD source compiles in metres; newton-metres, cubic metres and m/s
  // are not lengths; fabric is bought by the metre; a body "flung metres" is prose;
  // a script works in SI and says so.
  const ALLOWED = /newton-metres|cubic metres|metres and yards|flung metres|about a metre|scale\(\[0\.001|OpenSCAD|SCAD|MuJoCo units are meters|millimeters causes|m\/s|scadUnits: 'm'|INSIDE A SCRIPT|[Ii]nside a script|as in every script/;
  const offending = (text: string): string[] => text
    .split(/(?<=[.;!?])\s+|\n/)
    .filter((s) => /\bmet(re|er)s?\b|\(m\)|\bin m\b/i.test(s) && !ALLOWED.test(s));

  it('mcp-docs.json', async () => {
    const fs = await import('fs');
    expect(offending(fs.readFileSync('mcp-docs.json', 'utf8'))).toEqual([]);
  });

  it('the copilot prompt', async () => {
    const fs = await import('fs');
    expect(offending(fs.readFileSync('src/components/systemInstructions.txt', 'utf8'))).toEqual([]);
  });
});

describe('scripts', () => {
  // A script works in SI (its numbers feed straight into the physics); it can
  // read a position in mm, as every other interface gives one.
  it('offers api.getPositionMm beside the SI api.getPosition', async () => {
    const fs = await import('fs');
    const src = fs.readFileSync('src/workers/physicsWorker.ts', 'utf8');
    const at = src.indexOf('getPositionMm: (bodyName?: string) =>');
    expect(at).toBeGreaterThan(-1);
    expect(src.slice(at, at + 400)).toMatch(/dat\.xpos\[bId \* 3\] \* 1000/);
    for (const doc of ['src/components/systemInstructions.txt', 'mcp-docs.json', 'src/components/inspector/ScriptEditorCard.tsx', 'src/components/docs/DocsModal.tsx']) {
      expect(fs.readFileSync(doc, 'utf8'), doc).toContain('getPositionMm');
    }
  });
});

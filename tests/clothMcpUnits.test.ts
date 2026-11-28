// A garment's body pos went over MCP in millimetres while its cloth fields
// were still metres, so one call mixed units. Every length of a cloth and a
// dress form now crosses the MCP boundary in millimetres, both ways, by one
// table per type (utils/cloth/clothUnits.ts); the scene still stores metres,
// and presets and saved scenes load as they are.

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  if (typeof globalThis.navigator === 'undefined') {
    Object.defineProperty(globalThis, 'navigator', { value: { hardwareConcurrency: 4 }, configurable: true });
  }
});

import type { SceneNode } from '../src/types/scene';
import type { ClothSpec } from '../src/types/cloth';
import { CLOTH_UNITS, BODY_FORM_UNITS, bodyFormToMcp, clothFromMcp, clothToMcp, bodyFormFromMcp } from '../src/utils/cloth/clothUnits';
import type { UnitNode } from '../src/utils/unitTable';
import { metresToMm } from '../src/utils/unitTable';
import { fillBodyDefaults } from '../src/hooks/mcp/bodyDefaults';
import { objectCommands } from '../src/hooks/mcp/objectCommands';
import { viewCommands } from '../src/hooks/mcp/viewCommands';
import { useStore } from '../src/store/useStore';
import { bodyFormNode, garmentNode } from '../src/utils/cloth/clothNodes';
import { objectReply, stateNode } from '../src/utils/objectReply';
import { PRESETS } from '../src/presets/presetScenes';

const LEN_MM = 123.5;
const UNITLESS = 0.37;

type Table = Record<string, UnitNode>;

/**
 * A value for every field the table names, at every depth: each length LEN_MM,
 * each unit-less field UNITLESS. Returns it as given over MCP and as it should
 * be stored, worked out from the table alone.
 */
function sample(table: Table, depth = 0): { mm: Record<string, unknown>; m: Record<string, unknown>; lengths: number } {
  const mm: Record<string, unknown> = {}, m: Record<string, unknown> = {};
  let lengths = 0;
  for (const [key, node] of Object.entries(table)) {
    if (node === 'len') { mm[key] = LEN_MM; m[key] = LEN_MM / 1000; lengths++; continue; }
    if (typeof node === 'string') { mm[key] = UNITLESS; m[key] = UNITLESS; continue; }
    if ('when' in node) {
      // Every sibling is UNITLESS, which no condition here excludes (tile is not false, along is not 'neckline').
      const inner = node.then;
      if (typeof inner === 'string') { mm[key] = LEN_MM; m[key] = inner === 'len' ? LEN_MM / 1000 : LEN_MM; lengths += inner === 'len' ? 1 : 0; continue; }
      const s = sample({ [key]: inner } as Table, depth);
      mm[key] = s.mm[key]; m[key] = s.m[key]; lengths += s.lengths;
      continue;
    }
    if ('columns' in node) {
      const width = Math.max(...node.columns) + 2;
      const row = (f: (x: number) => number) => Array.from({ length: width }, (_, i) => (node.columns.includes(i) ? f(LEN_MM) : UNITLESS));
      mm[key] = [row((x) => x)]; m[key] = [row((x) => x / 1000)]; lengths += node.columns.length;
      continue;
    }
    expect(depth, `tables nest past any real spec at ${key}`).toBeLessThan(8);
    const s = sample(node.table() as Table, depth + 1);
    // As a list of one, which every list field is, and a single object is converted the same.
    mm[key] = [s.mm]; m[key] = [s.m]; lengths += s.lengths;
    if (node.bare) { (mm[key] as unknown[]).push(LEN_MM); (m[key] as unknown[]).push(LEN_MM / 1000); lengths++; }
  }
  return { mm, m, lengths };
}

describe('cloth and dress-form units at the MCP boundary', () => {
  it('converts every length the tables name, mm in to metres stored and back to the same mm', () => {
    const { mm, m, lengths } = sample(CLOTH_UNITS as unknown as Table);
    expect(lengths).toBeGreaterThan(80);
    const stored = clothFromMcp(mm as unknown as ClothSpec);
    expect(stored).toStrictEqual(m);
    expect(clothToMcp(stored)).toStrictEqual(mm);
    const form = sample(BODY_FORM_UNITS as unknown as Table);
    expect(bodyFormFromMcp(form.mm as never)).toStrictEqual(form.m);
    expect(bodyFormToMcp(form.m as never)).toStrictEqual(form.mm);
  });

  it('leaves fractions, degrees, ratios, counts, directions, moduli, densities and words as they are', () => {
    const spec = {
      garment: {
        garment: 'dress', fitTo: 'form', flare: 1.6, from: 0.3, to: 0.7, gores: 6, top: 'waist',
        lapels: { rollAt: 0.8, width: 75 },
        trims: [{ kind: 'zipper', along: 'opening', fastened: 0.85 }],
        fullness: [{ along: 'waist', kind: 'knife', ratio: 3, count: 8, at: [0.25, 0.75], from: 0.1, to: 0.9, stitched: 40 }],
        pockets: [{ panel: 'front', at: [0.5, 0.6], width: 110 }],
        darts: [{ name: 'elbow', apex: { limb: 'armL', along: 0.5, dAlong: 20, face: [0, 1, 0] }, direction: [0, 0, 1], length: 60 }],
        edges: [{ along: 'neckline', profile: { points: [[0, 1], [1, 0.4]], repeat: 2 }, width: 15 }],
        attached: [{ name: 'frill', outline: [[0, 0], [400, 0], [400, 60]], sewn: [0, 1], along: 'hem', span: [0.9, 0.1], repeat: 3, joins: [{ a: [0, 1], b: [2, 3] }] }],
        rods: [{ along: 'side', stiffness: 2, z: [900, 1200] }],
        pattern: { svg: '<svg/>', scale: 2, tile: false, angle: 45 },
      },
      materialOverrides: { arealDensity: 0.2, young: 2e5, poisson: 0.3, thickness: 0.8, bendFactor: 0.1, give: 0.05, easeIn: 0.03, windCd: 1.2 },
      arrange: [{ piece: 'hood', turn: 165 }],
      ties: [{ piece: 'sail', edge: 'top', at: 0.5, anchor: [100, 0, 2000] }],
      pieces: [{ name: 'p', edges: [{ id: 'e', pts: [[0, 0]] }], placement: { kind: 'wrap', origin: [0, 0, 500], axis: [0, 0, 1], ref: [1, 0, 0], radius: 150, taper: 0.2, startU: 30 }, spacingScale: 0.5 }],
      sewTime: 1.5, layer: 2,
    } as unknown as ClothSpec;
    const s = clothFromMcp(spec) as unknown as typeof spec & Record<string, never>;
    const g = s.garment!;
    expect([g.flare, g.from, g.to, g.gores, g.top]).toEqual([1.6, 0.3, 0.7, 6, 'waist']);
    expect(g.lapels).toEqual({ rollAt: 0.8, width: 0.075 });
    expect(g.trims![0].fastened).toBe(0.85);
    expect(g.fullness![0]).toEqual({ along: 'waist', kind: 'knife', ratio: 3, count: 8, at: [0.25, 0.75], from: 0.1, to: 0.9, stitched: 0.04 });
    expect(g.pockets![0]).toEqual({ panel: 'front', at: [0.5, 0.6], width: 0.11 });
    expect((g.darts as never[])[0]).toEqual({ name: 'elbow', apex: { limb: 'armL', along: 0.5, dAlong: 0.02, face: [0, 1, 0] }, direction: [0, 0, 1], length: 0.06 });
    // A neckline's profile is a fraction of its depth; its widening is a length.
    expect(g.edges![0]).toEqual({ along: 'neckline', profile: { points: [[0, 1], [1, 0.4]], repeat: 2 }, width: 0.015 });
    expect(g.attached![0]).toEqual({ name: 'frill', outline: [[0, 0], [0.4, 0], [0.4, 0.06]], sewn: [0, 1], along: 'hem', span: [0.9, 0.1], repeat: 3, joins: [{ a: [0, 1], b: [2, 3] }] });
    expect(g.rods![0]).toEqual({ along: 'side', stiffness: 2, z: [0.9, 1.2] });
    // Fitted once to each piece, a print's scale is a factor, not a width.
    expect(g.pattern).toEqual({ svg: '<svg/>', scale: 2, tile: false, angle: 45 });
    expect(s.materialOverrides).toEqual({ arealDensity: 0.2, young: 2e5, poisson: 0.3, thickness: 0.0008, bendFactor: 0.1, give: 0.05, easeIn: 0.03, windCd: 1.2 });
    expect(s.arrange).toEqual([{ piece: 'hood', turn: 165 }]);
    expect(s.ties![0]).toEqual({ piece: 'sail', edge: 'top', at: 0.5, anchor: [0.1, 0, 2] });
    expect(s.pieces![0].placement).toEqual({ kind: 'wrap', origin: [0, 0, 0.5], axis: [0, 0, 1], ref: [1, 0, 0], radius: 0.15, taper: 0.2, startU: 0.03 });
    expect([s.pieces![0].spacingScale, s.sewTime, s.layer]).toEqual([0.5, 1.5, 2]);
    // A hem's profile is a length; a tiled print's scale is a tile's width.
    const hem = clothFromMcp({ garment: { garment: 'skirt', edges: [{ along: 'hem', profile: { points: [[0, 0], [0.5, 100]] } }], pattern: { svg: '', scale: 250 } } } as ClothSpec);
    expect(hem.garment!.edges![0].profile.points).toEqual([[0, 0], [0.5, 0.1]]);
    expect(hem.garment!.pattern!.scale).toBe(0.25);
    // The pose stays in degrees, skin tone a fraction, the figure a word.
    expect(bodyFormFromMcp({ figure: 'female', waist: 700, armAngle: 45, elbowBend: 80, stance: 5, kneeBend: 10, skinTone: 0.4 }))
      .toEqual({ figure: 'female', waist: 0.7, armAngle: 45, elbowBend: 80, stance: 5, kneeBend: 10, skinTone: 0.4 });
    // Unset and null are left alone.
    expect(bodyFormFromMcp({ figure: 'male', inseam: null as never })).toEqual({ figure: 'male', inseam: null });
  });

  it('reads back the shortest millimetres that write back to the same metres', () => {
    for (const m of [0.035, 0.1, 0.22, 0.0008, 1.07, 0.123456789, 1e-7, -0.015, 0]) {
      const mm = metresToMm(m);
      expect(mm / 1000).toBe(m);
    }
    expect(metresToMm(0.035)).toBe(35);
    expect(metresToMm(0.0008)).toBe(0.8);
  });

  it('builds a garment and its form from millimetres (build_scene, update_scene and add_object all fill bodies this way)', () => {
    const form = fillBodyDefaults({ name: 'form', bodyForm: { figure: 'female', height: 1700, waist: 700, armAngle: 45 }, geoms: [] } as never);
    expect(form.bodyForm!.height).toBe(1.7);
    expect(form.bodyForm!.waist).toBe(0.7);
    expect(form.bodyForm!.armAngle).toBe(45);
    const dress = fillBodyDefaults({
      name: 'dress', pos: [0, 0, 1000], geoms: [],
      cloth: { garment: { garment: 'dress', fitTo: 'form', ease: 60, length: 550, flare: 1.5, collar: { stand: 30, fall: 45 }, sculpt: [{ at: [0, -150, 1100], radius: 80, amount: 20 }] }, spacing: 20, layer: 0 },
    } as never);
    expect(dress.pos).toEqual([0, 0, 1]);
    expect(dress.cloth!.garment).toMatchObject({ ease: 0.06, length: 0.55, flare: 1.5, collar: { stand: 0.03, fall: 0.045 }, sculpt: [{ at: [0, -0.15, 1.1], radius: 0.08, amount: 0.02 }] });
    expect(dress.cloth!.spacing).toBe(0.02);
    // physics_get_object and the scene-wide replies give it back as written.
    const reply = objectReply(dress, { scene: [form, dress] }) as { cloth: ClothSpec };
    expect(reply.cloth.garment).toMatchObject({ ease: 60, length: 550, flare: 1.5, collar: { stand: 30, fall: 45 }, sculpt: [{ at: [0, -150, 1100], radius: 80, amount: 20 }] });
    expect(reply.cloth.spacing).toBe(20);
    expect((stateNode(form).bodyForm!).height).toBe(1700);
  });

  describe('through the bridge', () => {
    beforeEach(() => {
      (globalThis as unknown as { window: unknown }).window = globalThis;
      useStore.setState({
        recompile: vi.fn().mockResolvedValue(undefined) as never,
        undoStack: [], redoStack: [], tempUndoState: null, lastInteractionType: null,
      });
    });

    it('update_object takes millimetres, and get_object and get_scene give them back', async () => {
      const form = bodyFormNode('form', 'form', { figure: 'female' });
      const skirt = garmentNode('skirt', 'skirt', { garment: 'skirt' }, form);
      useStore.getState().updateScene({ nodes: [form, skirt] }, true);
      const r = await objectCommands.UPDATE_OBJECT({
        targetId: 'skirt',
        updates: { cloth: { ...clothToMcp(skirt.cloth!), garment: { garment: 'skirt', fitTo: 'form', length: 420, trims: [{ kind: 'stitch', along: 'hem', offset: [3, 9] }] } } },
      } as never, { store: useStore.getState() } as never) as { ok: boolean };
      expect(r.ok).toBe(true);
      const stored = useStore.getState().sceneGraph.nodes.find((n) => n.id === 'skirt') as SceneNode;
      expect(stored.cloth!.garment!.length).toBe(0.42);
      expect(stored.cloth!.garment!.trims![0].offset).toEqual([0.003, 0.009]);
      expect(stored.cloth!.layer).toBe(skirt.cloth!.layer);

      const got = await viewCommands.GET_OBJECT({ targetId: 'skirt' } as never, { store: useStore.getState() } as never) as { cloth: ClothSpec; clothSummary: { draftResolved: { length: number; ease: number } } };
      expect(got.cloth.garment!.length).toBe(420);
      expect(got.cloth.garment!.trims![0].offset).toEqual([3, 9]);
      expect(got.clothSummary.draftResolved.length).toBe(420);

      const scene = await viewCommands.GET_SCENE({} as never, { store: useStore.getState() } as never) as { nodes: SceneNode[] };
      const back = scene.nodes.find((n) => n.id === 'skirt')!;
      expect(back.cloth!.garment!.length).toBe(420);
      expect(scene.nodes.find((n) => n.id === 'form')!.bodyForm!.height).toBe(metresToMm(form.bodyForm!.height));
      // The store's own copy is untouched by the reply.
      expect((useStore.getState().sceneGraph.nodes.find((n) => n.id === 'skirt') as SceneNode).cloth!.garment!.length).toBe(0.42);
    });
  });

  describe('every preset', () => {
    const named = Object.entries(PRESETS as Record<string, { scene?: { nodes: SceneNode[] } }>);
    const clothy = (nodes: SceneNode[]): SceneNode[] => nodes.flatMap((n) => [...(n.cloth || n.bodyForm ? [n] : []), ...clothy(n.children ?? [])]);

    it('has cloth presets to check', () => {
      expect(named.filter(([, p]) => clothy(p.scene?.nodes ?? []).length).length).toBeGreaterThan(5);
    });

    it('loads with its cloth and forms bit-identical, in metres', () => {
      useStore.setState({ recompile: vi.fn().mockResolvedValue(undefined) as never });
      for (const [name, p] of named) {
        const source = clothy(p.scene?.nodes ?? []);
        if (!source.length) continue;
        useStore.getState().loadPreset(name);
        const loaded = clothy(useStore.getState().sceneGraph.nodes);
        expect(loaded.map((n) => [n.cloth, n.bodyForm]), name).toStrictEqual(source.map((n) => [n.cloth, n.bodyForm]));
      }
    });

    // Exact wherever some double of millimetres divides back to it; a few computed
    // metres (0.11026548245743673) have none, and come back the double beside them.
    it('comes back from millimetres as it went: what get_scene gives, update_scene takes back', () => {
      let numbers = 0, inexact = 0;
      const same = (a: unknown, b: unknown, at: string): void => {
        if (typeof b === 'number') {
          numbers++;
          expect(typeof a, at).toBe('number');
          if (a !== b) { inexact++; expect(Math.abs((a as number) - b), at).toBeLessThanOrEqual(Number.EPSILON * Math.abs(b)); }
          return;
        }
        if (Array.isArray(b)) { expect(Array.isArray(a) && a.length === b.length, at).toBe(true); b.forEach((x, i) => same((a as unknown[])[i], x, `${at}[${i}]`)); return; }
        if (b && typeof b === 'object') {
          expect(Object.keys(a as object).sort(), at).toEqual(Object.keys(b).sort());
          for (const [k, x] of Object.entries(b)) same((a as Record<string, unknown>)[k], x, `${at}.${k}`);
          return;
        }
        expect(a, at).toBe(b);
      };
      for (const [name, p] of named) {
        for (const n of clothy(p.scene?.nodes ?? [])) {
          if (n.cloth) same(clothFromMcp(clothToMcp(n.cloth)), n.cloth, `${name}/${n.name}.cloth`);
          if (n.bodyForm) same(bodyFormFromMcp(bodyFormToMcp(n.bodyForm)), n.bodyForm, `${name}/${n.name}.bodyForm`);
        }
      }
      expect(numbers).toBeGreaterThan(500);
      expect(inexact / numbers).toBeLessThan(0.05);
    });

    it('names no cloth or form field the tables do not', () => {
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
      for (const [, p] of named) {
        for (const n of clothy(p.scene?.nodes ?? [])) {
          walk(n.cloth, CLOTH_UNITS as unknown as Table, 'cloth');
          walk(n.bodyForm, BODY_FORM_UNITS as unknown as Table, 'bodyForm');
        }
      }
      expect([...unknown]).toEqual([]);
    });
  });
});

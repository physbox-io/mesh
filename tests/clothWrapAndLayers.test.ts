/**
 * Wrapping flat pieces round a body form (scarf > 360°, toga) and overlapping
 * cloth layers starting clear (multi-tier tutu, wrap-front dress/skirt).
 */
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import type { ClothEdge, GarmentDraft } from '../src/types/cloth';
import type { SceneNode } from '../src/types/scene';
import { bodyFormNode, garmentNode } from '../src/utils/cloth/clothNodes';
import { bodyLandmarks } from '../src/utils/cloth/bodyForm';
import { clothModel } from '../src/utils/cloth/clothModel';
import { clothRun } from './clothSimHarness';
import { clothCrossings } from './clothIntersections';

function rectEdges(w: number, h: number, u0 = 0, v0 = 0): ClothEdge[] {
  return [
    { id: 'bottom', pts: [[u0, v0], [u0 + w, v0]] },
    { id: 'right', pts: [[u0 + w, v0], [u0 + w, v0 + h]] },
    { id: 'top', pts: [[u0 + w, v0 + h], [u0, v0 + h]] },
    { id: 'left', pts: [[u0, v0 + h], [u0, v0]] },
  ];
}

function modelCrossings(node: SceneNode, scene: SceneNode[]): number {
  const m = clothModel(node, new THREE.Matrix4(), scene);
  const piece: string[] = [];
  for (const gr of m.groups) for (const p of gr.particles) piece[p] = gr.name;
  return clothCrossings(m.x0, m.tris, m.stitches, (i) => piece[i] ?? '').length;
}

describe('wrapping a flat piece round the form (GirthPlacement & WrapPlacement)', () => {
  it('wraps a flat scarf > 360° around the neck with GirthPlacement: 0 crossings at start, clear of form, settles cleanly', async () => {
    const form = bodyFormNode('form', 'form', { figure: 'female' });
    const L = bodyLandmarks(form.bodyForm!);
    // 0.9 m long x 0.10 m wide scarf (> 2 full turns around a ~0.35 m neck)
    const scarf: SceneNode = {
      id: 'scarf',
      name: 'scarf',
      pos: [0, 0, 0],
      cloth: {
        material: 'flannel',
        spacing: 0.025,
        sewTime: 0,
        pieces: [{
          name: 'scarf',
          edges: rectEdges(0.9, 0.1, 0, -0.05),
          placement: { kind: 'plane' },
          start: {
            kind: 'girth',
            fitTo: 'form',
            origin: [0, 0, L.hpsZ + 0.03],
            facing: 'front',
            gap: 0.01,
          },
        }],
      },
    } as SceneNode;

    // 0 self-crossings at t = 0 before any solver step
    expect(modelCrossings(scarf, [form, scarf])).toBe(0);

    const r = await clothRun([form, scarf]);
    expect(r.crossings()).toEqual([]);
    expect(r.clearance()).toBeGreaterThan(-0.002);

    r.run(0.5);
    expect(r.crossings()).toEqual([]);
    expect(r.clearance()).toBeGreaterThan(-0.004);
  }, 120_000);

  it('wraps a flat scarf > 360° around the neck with WrapPlacement (spiral + fitTo): 0 crossings at start and after settle', async () => {
    const form = bodyFormNode('form', 'form', { figure: 'female' });
    const L = bodyLandmarks(form.bodyForm!);
    const scarf: SceneNode = {
      id: 'scarf_wrap',
      name: 'scarf_wrap',
      pos: [0, 0, 0],
      cloth: {
        material: 'jersey',
        spacing: 0.025,
        sewTime: 0,
        pieces: [{
          name: 'scarf',
          edges: rectEdges(0.85, 0.09, 0, -0.045),
          placement: { kind: 'plane' },
          start: {
            kind: 'wrap',
            fitTo: 'form',
            origin: [0, 0, L.hpsZ + 0.03],
            axis: [0, 0, 1],
            ref: [0, -1, 0],
            radius: 0.065,
            gap: 0.01,
          },
        }],
      },
    } as SceneNode;

    expect(modelCrossings(scarf, [form, scarf])).toBe(0);

    const r = await clothRun([form, scarf]);
    expect(r.crossings()).toEqual([]);
    expect(r.clearance()).toBeGreaterThan(-0.002);

    r.run(0.5);
    expect(r.crossings()).toEqual([]);
  }, 120_000);

  it('wraps a toga / draped flat cloth > 360° around the torso with helical pitch: 0 crossings at start, settles cleanly', async () => {
    const form = bodyFormNode('form', 'form', { figure: 'male' });
    const L = bodyLandmarks(form.bodyForm!);
    // 1.6 m long x 0.40 m tall toga cloth wrapping ~1.5 turns diagonally around the torso
    const toga: SceneNode = {
      id: 'toga',
      name: 'toga',
      pos: [0, 0, 0],
      cloth: {
        material: 'linen',
        spacing: 0.035,
        sewTime: 0,
        pieces: [{
          name: 'toga',
          edges: rectEdges(1.6, 0.4, 0, -0.2),
          placement: { kind: 'plane' },
          start: {
            kind: 'girth',
            fitTo: 'form',
            origin: [0, 0, L.waistZ + 0.05],
            facing: 'front',
            gap: 0.012,
            pitch: 0.08,
          },
        }],
        // Pin the upper edge at the shoulder so the draped toga stays on the form while settling
        ties: [{ piece: 'toga', edge: 'top', at: 0.25, to: 'form' }],
      },
    } as SceneNode;

    expect(modelCrossings(toga, [form, toga])).toBe(0);

    const r = await clothRun([form, toga]);
    expect(r.crossings()).toEqual([]);
    expect(r.clearance()).toBeGreaterThan(-0.002);

    r.run(0.5);
    expect(r.crossings()).toEqual([]);
  }, 120_000);
});

describe('overlapping layers start clear (tutu, wrap dress)', () => {
  it('starts a 3-tier ruffled tutu (stacked attached tiers on one garment) with 0 crossings and settles cleanly', async () => {
    const form = bodyFormNode('form', 'form', { figure: 'female' });
    // Flared skirt tier outline (wider at hem than waist, gathered round the waist)
    const tierOutline = (len: number): [number, number][] => [
      [0, len], [0.9, len], [1.05, 0], [-0.15, 0],
    ];
    const tutuDraft: GarmentDraft = {
      garment: 'skirt',
      material: 'tulle',
      length: 0.28,
      flare: 0.4,
      attached: [
        { name: 'tier1', along: 'waist', outline: tierOutline(0.24), sewn: [0, 1], material: 'tulle' },
        { name: 'tier2', along: 'waist', outline: tierOutline(0.20), sewn: [0, 1], material: 'tulle' },
        { name: 'tier3', along: 'waist', outline: tierOutline(0.16), sewn: [0, 1], material: 'tulle' },
      ],
    };
    const tutu = garmentNode('tutu', 'tutu', tutuDraft, form);

    expect(modelCrossings(tutu, [form, tutu])).toBe(0);

    const r = await clothRun([form, tutu]);
    expect(r.crossings()).toEqual([]);

    r.run(0.5);
    expect(r.crossings()).toEqual([]);
  }, 180_000);

  it('starts a 3-layer multi-garment tutu (layers 0, 1, 2 on the same form) with 0 crossings and settles cleanly', async () => {
    const form = bodyFormNode('form', 'form', { figure: 'female' });
    const skirt0 = garmentNode('skirt0', 'skirt0', { garment: 'skirt', material: 'tulle', length: 0.30, flare: 0.35 }, form);
    skirt0.cloth!.layer = 0;
    const skirt1 = garmentNode('skirt1', 'skirt1', { garment: 'skirt', material: 'tulle', length: 0.25, flare: 0.40 }, form);
    skirt1.cloth!.layer = 1;
    const skirt2 = garmentNode('skirt2', 'skirt2', { garment: 'skirt', material: 'tulle', length: 0.20, flare: 0.45 }, form);
    skirt2.cloth!.layer = 2;

    const r = await clothRun([form, skirt0, skirt1, skirt2]);
    const interLayer = (cs: ReturnType<typeof r.crossings>) => cs.filter((c) => c.edgePiece.split('__')[0] !== c.triPiece.split('__')[0]);
    const through = (cs: ReturnType<typeof r.crossings>) => cs.filter((c) => c.depth >= 2e-4);
    expect(interLayer(r.crossings())).toEqual([]);
    expect(through(r.crossings())).toEqual([]);

    r.run(0.5);
    expect(interLayer(r.crossings())).toEqual([]);
    expect(through(r.crossings())).toEqual([]);
  }, 180_000);

  it('starts a wrap-front dress (wide lapping front stand) with 0 crossings and settles cleanly', async () => {
    const form = bodyFormNode('form', 'form', { figure: 'female' });
    const wrapDress = garmentNode('wrap_dress', 'wrap_dress', {
      garment: 'dress',
      material: 'silkCharmeuse',
      opening: true,
      neckline: 0.14,
      edges: [{ along: 'neckline', profile: { points: [[0, 1], [1, 0]] } }],
      trims: [{ kind: 'button', along: 'opening', fastened: true, lap: 'right', stand: 0.12 }],
    }, form);

    expect(modelCrossings(wrapDress, [form, wrapDress])).toBe(0);

    const r = await clothRun([form, wrapDress]);
    expect(r.crossings()).toEqual([]);

    r.run(0.5);
    expect(r.crossings()).toEqual([]);
  }, 180_000);

  it('starts a flat-piece overlapping wrap skirt (two GirthPlacement panels lapping at front) with 0 crossings', async () => {
    const form = bodyFormNode('form', 'form', { figure: 'female' });
    const L = bodyLandmarks(form.bodyForm!);
    const wrapSkirt: SceneNode = {
      id: 'wrap_skirt',
      name: 'wrap_skirt',
      pos: [0, 0, 0],
      cloth: {
        material: 'linen',
        spacing: 0.035,
        sewTime: 0,
        pieces: [
          {
            name: 'under_panel',
            edges: rectEdges(0.65, 0.35, 0, -0.35),
            placement: { kind: 'plane' },
            start: { kind: 'girth', fitTo: 'form', origin: [0, 0, L.waistZ], facing: 'right', gap: 0.01 },
          },
          {
            name: 'over_panel',
            edges: rectEdges(0.65, 0.35, 0, -0.35),
            placement: { kind: 'plane' },
            start: { kind: 'girth', fitTo: 'form', origin: [0, 0, L.waistZ], facing: 'left', clockwise: true, gap: 0.01 },
          },
        ],
        ties: [
          { piece: 'under_panel', edge: 'top', to: 'form' },
          { piece: 'over_panel', edge: 'top', to: 'form' },
        ],
      },
    } as SceneNode;

    expect(modelCrossings(wrapSkirt, [form, wrapSkirt])).toBe(0);

    const r = await clothRun([form, wrapSkirt]);
    expect(r.crossings()).toEqual([]);

    r.run(0.5);
    expect(r.crossings()).toEqual([]);
  }, 120_000);
});

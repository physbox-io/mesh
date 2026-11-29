// Sculpting, drawn cuts and a piece's own fabric reached only the garment's
// own panels: a collar or a pocket ignored them. A piece placed as worn (a
// detached one) takes the sculpt as the garment's cloth does, is cut by a cut
// drawn across it, and takes its own fabric and colour by its name.

import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { clothModel, type ClothModel } from '../src/utils/cloth/clothModel';
import { bodyFormNode, garmentNode } from '../src/utils/cloth/clothNodes';
import { detachPieces } from '../src/utils/cloth/garmentDetach';
import { cutAttached } from '../src/utils/cloth/attachedCurves';
import type { GarmentAttachment, GarmentDraft } from '../src/types/cloth';
import { offSurface } from './clothSurfaceDistance';

const form = bodyFormNode('form', 'form', { figure: 'female' });
const build = (draft: Omit<GarmentDraft, 'fitTo'>) => {
  const n = garmentNode('g', 'g', draft, form);
  return { node: n, model: clothModel(n, new THREE.Matrix4(), [form, n]) };
};
const group = (m: ClothModel, piece: string) => m.groups.find((g) => g.name === `g__${piece}`)!;
const pts = (m: ClothModel, piece: string) => group(m, piece).particles.map((p) => [m.x0[3 * p], m.x0[3 * p + 1], m.x0[3 * p + 2]]);
const flatArea = (m: ClothModel, piece: string) => {
  const f = group(m, piece).flat!;
  let s = 0;
  for (let i = 0; i < f.outline.length; i++) { const p = f.uv[f.outline[i]], q = f.uv[f.outline[(i + 1) % f.outline.length]]; s += p[0] * q[1] - q[0] * p[1]; }
  return Math.abs(s / 2);
};

const detached = (draft: GarmentDraft, which: string) => {
  const { node, model } = build(draft);
  return { model, draft: detachPieces(node.cloth!.garment!, model, 'g', which, (p) => p, form.bodyForm!).draft };
};

describe('every tool on every piece', () => {
  it('sculpting moves a detached collar, and a garment sculpted before it was detached keeps it where it was', () => {
    const { model: before, draft } = detached({ garment: 'tshirt', material: 'woven', collar: { stand: 0.035, fall: 0 } }, 'collar');
    const was = pts(before, 'collar');
    // A dab at the collar's highest point, out 2 cm.
    const top = was.reduce((a, b) => (b[2] > a[2] ? b : a));
    const sculpted = build({ ...draft, sculpt: [{ at: [top[0], top[1], top[2]] as [number, number, number], radius: 0.05, amount: 0.02 }] }).model;
    const now = pts(sculpted, 'collar');
    const far = Math.max(...now.map((q) => Math.min(...was.map((p) => Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2])))));
    expect(far).toBeGreaterThan(0.01);
    // Detached from a garment sculpted there, it is built where it was.
    const dab = { at: [top[0], top[1], top[2] - 0.08] as [number, number, number], radius: 0.06, amount: 0.01 };
    const s0 = detached({ garment: 'tshirt', material: 'woven', collar: { stand: 0.035, fall: 0 }, sculpt: [dab] }, 'collar');
    // On the surface it had (its points are meshed afresh: off its old points by up to half a step).
    expect(offSurface(pts(build(s0.draft).model, 'collar'), pts(s0.model, 'collar'), group(s0.model, 'collar').tris)).toBeLessThan(0.003);
  }, 240_000);

  it('a detached piece takes its own fabric and colour by its name', () => {
    const { draft } = detached({ garment: 'tshirt', material: 'woven', collar: {} }, 'collar');
    const m = build({ ...draft, pieceFabrics: [{ piece: 'collar', material: 'leather', rgba: [0.7, 0.1, 0.1, 1] }] }).model;
    expect(group(m, 'collar').material).toBe('leather');
    expect(group(m, 'collar').rgba).toEqual([0.7, 0.1, 0.1, 1]);
  }, 180_000);

  it('a cut drawn across a detached pocket cuts it, its sides still sewn on', () => {
    const { model: before, draft } = detached({ garment: 'jacket', material: 'woven', trims: [], pockets: [{ panel: 'front', at: [0.6, 0.3], height: 0.14 }] }, 'pocket_frontL');
    const p = pts(before, 'pocket_frontL');
    const zMid = (Math.min(...p.map((q) => q[2])) + Math.max(...p.map((q) => q[2]))) / 2;
    const x0 = Math.min(...p.map((q) => q[0])) - 0.03, x1 = Math.max(...p.map((q) => q[0])) + 0.03;
    // Across it at its middle, on it (points from the pocket as it lies).
    const line: [number, number, number][] = [];
    for (let k = 0; k <= 10; k++) {
      const x = x0 + ((x1 - x0) * k) / 10;
      const near = p.reduce((a, b) => (Math.hypot(b[0] - x, b[2] - zMid) < Math.hypot(a[0] - x, a[2] - zMid) ? b : a));
      line.push([x, near[1], zMid]);
    }
    const a = draft.attached!.find((x) => x.name === 'pocket_frontL')!;
    const r = cutAttached(a, [{ name: 'trim', kind: 'cut', points: line }]);
    expect(r.cutBy).toEqual(['trim']);
    const ar = (o: number[][]) => { let s = 0; for (let i = 0; i < o.length; i++) { const u = o[i], v = o[(i + 1) % o.length]; s += u[0] * v[1] - v[0] * u[1]; } return Math.abs(s / 2); };
    expect(ar(r.piece.outline)).toBeLessThan(0.7 * ar(a.outline));
    expect(ar(r.piece.outline)).toBeGreaterThan(0.3 * ar(a.outline));
    const n = r.piece.outline.length;
    expect((r.piece.sewn![1] - r.piece.sewn![0] + n) % n).toBeGreaterThan(2);
    // Built with the line drawn on the garment, the pocket is cut so.
    const m = build({ ...draft, curves: [{ name: 'trim', kind: 'cut', points: line }] }).model;
    expect(flatArea(m, 'pocket_frontL')).toBeLessThan(0.75 * flatArea(before, 'pocket_frontL'));
  }, 240_000);

  it('carries other pieces’ joins onto the outline as cut', () => {
    const sq: GarmentAttachment = {
      name: 'a', outline: [[0, 0], [0.1, 0], [0.1, 0.1], [0, 0.1]], sewn: [0, 1],
      worn: [[0, 0, 0, 0, 1], [0.1, 0, 0.1, 0, 1], [0.1, 0.1, 0.1, 0, 1.1], [0, 0.1, 0, 0, 1.1]],
    };
    const other: GarmentAttachment = { name: 'b', outline: [[0, 0], [1, 0], [1, 1]], along: 'hem', joins: [{ a: [0, 1], b: [0, 1], with: 'a' }] };
    // Across the top third, level: the bottom (sewn, and joined to b) kept.
    const r = cutAttached(sq, [{ name: 'c', kind: 'cut', points: [[-0.05, 0, 1.07], [0.15, 0, 1.07]] }], [other]);
    expect(r.piece.outline.length).toBeGreaterThanOrEqual(4);
    expect(Math.max(...r.piece.outline.map((q) => q[1]))).toBeCloseTo(0.07, 3);
    expect(r.piece.sewn).toEqual([1, 2]);
    expect(r.others[0].joins![0].b).toEqual([1, 2]);
  });
});

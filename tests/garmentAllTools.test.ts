// Sculpting, drawn cuts and a piece's own fabric reached only the garment's
// own panels: a collar or a pocket ignored them. A piece placed as worn (a
// detached one) takes the sculpt as the garment's cloth does, is cut by a cut
// drawn across it, and takes its own fabric and colour by its name.

import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { clothModel, type ClothModel } from '../src/utils/cloth/clothModel';
import { bodyFormNode, garmentNode } from '../src/utils/cloth/clothNodes';
import { detachPieces } from '../src/utils/cloth/garmentDetach';
import { linesOnAttached } from '../src/utils/cloth/attachedCurves';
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

  // A detached pocket, and a line across its middle on it (points from the pocket as it lies).
  const pocketAndLine = () => {
    const { model: before, draft } = detached({ garment: 'jacket', material: 'woven', trims: [], pockets: [{ panel: 'front', at: [0.6, 0.3], height: 0.14 }] }, 'pocket_frontL');
    const p = pts(before, 'pocket_frontL');
    const zMid = (Math.min(...p.map((q) => q[2])) + Math.max(...p.map((q) => q[2]))) / 2;
    const zTop = Math.max(...p.map((q) => q[2]));
    const x0 = Math.min(...p.map((q) => q[0])) - 0.03, x1 = Math.max(...p.map((q) => q[0])) + 0.03, xm = (x0 + x1) / 2;
    const on = (x: number, z: number): [number, number, number] => { const near = p.reduce((a, b) => (Math.hypot(b[0] - x, b[2] - z) < Math.hypot(a[0] - x, a[2] - z) ? b : a)); return [x, near[1], z]; };
    const across = Array.from({ length: 11 }, (_, k) => on(x0 + ((x1 - x0) * k) / 10, zMid));
    // From above its open top, down to its middle.
    const down = Array.from({ length: 9 }, (_, k) => on(xm, zTop + 0.03 - ((zTop + 0.03 - zMid) * k) / 8));
    return { before, draft, across, down };
  };
  const ar = (o: number[][]) => { let s = 0; for (let i = 0; i < o.length; i++) { const u = o[i], v = o[(i + 1) % o.length]; s += u[0] * v[1] - v[0] * u[1]; } return Math.abs(s / 2); };

  it('a cut drawn on a detached pocket cuts it alone, its sides still sewn on, the front under it whole', () => {
    const { before, draft, across } = pocketAndLine();
    const a = draft.attached!.find((x) => x.name === 'pocket_frontL')!;
    const r = linesOnAttached(draft.attached!, [{ name: 'trim', kind: 'cut', points: across, on: 'pocket_frontL' }]);
    expect(r.done).toEqual(['trim']);
    const cut = r.list.find((x) => x.name === 'pocket_frontL')!;
    expect(ar(cut.outline)).toBeLessThan(0.7 * ar(a.outline));
    expect(ar(cut.outline)).toBeGreaterThan(0.3 * ar(a.outline));
    const n = cut.outline.length;
    expect((cut.sewn![1] - cut.sewn![0] + n) % n).toBeGreaterThan(2);
    const m = build({ ...draft, curves: [{ name: 'trim', kind: 'cut', points: across, on: 'pocket_frontL' }] }).model;
    expect(m.warnings ?? []).toEqual([]);
    expect(flatArea(m, 'pocket_frontL')).toBeLessThan(0.75 * flatArea(before, 'pocket_frontL'));
    // The line is the pocket's: the front under it is cut as it was.
    expect(group(m, 'frontL').particles.length).toBe(group(before, 'frontL').particles.length);
    expect(flatArea(m, 'frontL')).toBeCloseTo(flatArea(before, 'frontL'), 9);
    // Drawn on a piece the settings still make, it says so and does nothing.
    const still = build({ garment: 'jacket', material: 'woven', trims: [], pockets: [{ panel: 'front', at: [0.6, 0.3] }], curves: [{ name: 'trim', kind: 'cut', points: across, on: 'pocket_frontL' }] }).model;
    expect(still.warnings?.some((w) => /curves\[0\]\.on 'pocket_frontL' is a piece the garment's settings make/.test(w))).toBe(true);
  }, 300_000);

  it('a seam across a detached piece parts it in two sewn back together; an opening across parts it, one in from an edge slits it', () => {
    const { draft, across, down } = pocketAndLine();
    const a = draft.attached!.find((x) => x.name === 'pocket_frontL')!;
    const seam = linesOnAttached(draft.attached!, [{ name: 'yoke', kind: 'seam', points: across, on: 'pocket_frontL' }]).list;
    const big = seam.find((x) => x.name === 'pocket_frontL')!, small = seam.find((x) => x.name === 'pocket_frontL_yoke')!;
    expect(ar(big.outline) + ar(small.outline)).toBeCloseTo(ar(a.outline), 4);
    expect(big.joins?.some((j) => j.with === 'pocket_frontL_yoke' && j.reversed)).toBe(true);
    const m = build({ ...draft, curves: [{ name: 'yoke', kind: 'seam', points: across, on: 'pocket_frontL' }] }).model;
    expect(m.warnings ?? []).toEqual([]);
    const gb = group(m, 'pocket_frontL'), gs = group(m, 'pocket_frontL_yoke');
    // Sewn together along the line: stitches between the two parts.
    const inB = new Set(gb.particles), inS = new Set(gs.particles);
    let sewnTogether = 0;
    for (let k = 0; k < m.stitches.length; k += 2) if ((inB.has(m.stitches[k]) && inS.has(m.stitches[k + 1])) || (inS.has(m.stitches[k]) && inB.has(m.stitches[k + 1]))) sewnTogether++;
    expect(sewnTogether).toBeGreaterThan(3);
    // Opened across: the two parts, not sewn.
    const open = linesOnAttached(draft.attached!, [{ name: 'vent', kind: 'open', points: across, on: 'pocket_frontL' }]).list;
    expect(open.find((x) => x.name === 'pocket_frontL')!.joins?.some((j) => j.with === 'pocket_frontL_vent')).toBeFalsy();
    expect(open.some((x) => x.name === 'pocket_frontL_vent')).toBe(true);
    // In from its top to its middle: one piece, its outline slit there (two lips, a hair apart), the same cloth.
    const slit = linesOnAttached(draft.attached!, [{ name: 'slit', kind: 'open', points: down, on: 'pocket_frontL' }]).list;
    const sp = slit.find((x) => x.name === 'pocket_frontL')!;
    expect(slit.filter((x) => x.name.startsWith('pocket_frontL')).length).toBe(1);
    expect(sp.outline.length).toBeGreaterThan(a.outline.length + 4);
    expect(ar(sp.outline)).toBeCloseTo(ar(a.outline), 3);
    const ms = build({ ...draft, curves: [{ name: 'slit', kind: 'open', points: down, on: 'pocket_frontL' }] }).model;
    expect(ms.warnings ?? []).toEqual([]);
    expect(flatArea(ms, 'pocket_frontL')).toBeCloseTo(flatArea(build(draft).model, 'pocket_frontL'), 3);
  }, 300_000);

  it('carries other pieces’ joins onto the outline as cut', () => {
    const sq: GarmentAttachment = {
      name: 'a', outline: [[0, 0], [0.1, 0], [0.1, 0.1], [0, 0.1]], sewn: [0, 1],
      worn: [[0, 0, 0, 0, 1], [0.1, 0, 0.1, 0, 1], [0.1, 0.1, 0.1, 0, 1.1], [0, 0.1, 0, 0, 1.1]],
    };
    const other: GarmentAttachment = { name: 'b', outline: [[0, 0], [1, 0], [1, 1]], along: 'hem', joins: [{ a: [0, 1], b: [0, 1], with: 'a' }] };
    // Across the top third, level: the bottom (sewn, and joined to b) kept.
    const r = linesOnAttached([sq, other], [{ name: 'c', kind: 'cut', points: [[-0.05, 0, 1.07], [0.15, 0, 1.07]], on: 'a' }]).list;
    expect(r[0].outline.length).toBeGreaterThanOrEqual(4);
    expect(Math.max(...r[0].outline.map((q) => q[1]))).toBeCloseTo(0.07, 3);
    expect(r[0].sewn).toEqual([1, 2]);
    expect(r[1].joins![0].b).toEqual([1, 2]);
  });
});

// A garment's own panels could only be reshaped by its settings, sculpting
// and drawn lines: a pattern piece could not be redrawn. `outlines` moves
// points of a panel's outline as cut, and the garment is sewn from the piece
// so drawn; a piece sewn on is redrawn by its own outline, its sewing kept.

import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { clothModel, type ClothModel } from '../src/utils/cloth/clothModel';
import { bodyFormNode, garmentNode } from '../src/utils/cloth/clothNodes';
import { addHandle, insertOutlinePoint, moveHandle, panelHandles, removeHandle, removeOutlinePoint, warpPiece } from '../src/utils/cloth/pieceOutline';
import { garmentPatternPieces } from '../src/utils/cloth/patternExport';
import { clothSpecProblems } from '../src/utils/cloth/clothValidate';
import type { GarmentAttachment, GarmentDraft } from '../src/types/cloth';

const form = bodyFormNode('form', 'form', { figure: 'female' });
const build = (draft: Omit<GarmentDraft, 'fitTo'>) => {
  const n = garmentNode('g', 'g', draft, form);
  return { node: n, model: clothModel(n, new THREE.Matrix4(), [form, n]) };
};
const flatOf = (m: ClothModel, piece: string) => m.groups.find((g) => g.name === `g__${piece}`)!.flat!;
const box = (uv: number[][]) => ({ u0: Math.min(...uv.map((q) => q[0])), u1: Math.max(...uv.map((q) => q[0])), v0: Math.min(...uv.map((q) => q[1])), v1: Math.max(...uv.map((q) => q[1])) });

describe('warpPiece', () => {
  // A 10 cm square, 11 points a side, its outline anticlockwise.
  const N = 11, uv: [number, number][] = [];
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) uv.push([i / (N - 1) / 10, j / (N - 1) / 10]);
  const at = (i: number, j: number) => j * N + i;
  const outline: number[] = [];
  for (let i = 0; i < N - 1; i++) outline.push(at(i, 0));
  for (let j = 0; j < N - 1; j++) outline.push(at(N - 1, j));
  for (let i = N - 1; i > 0; i--) outline.push(at(i, N - 1));
  for (let j = N - 1; j > 0; j--) outline.push(at(0, j));
  const corners: [number, number][] = [[0, 0], [0.1, 0], [0.1, 0.1], [0, 0.1]];

  it('moves nothing when nothing is moved', () => {
    const w = warpPiece(uv, outline, [{ from: corners, to: corners }]);
    w.forEach((q, i) => { expect(q[0]).toBeCloseTo(uv[i][0], 9); expect(q[1]).toBeCloseTo(uv[i][1], 9); });
  });

  it('carries the outline with its handles and the cloth inside with the outline', () => {
    const to = corners.map((q) => [q[0], q[1]] as [number, number]);
    to[2] = [0.13, 0.12];
    const w = warpPiece(uv, outline, [{ from: corners, to }]);
    expect(w[at(N - 1, N - 1)][0]).toBeCloseTo(0.13, 9);
    expect(w[at(N - 1, N - 1)][1]).toBeCloseTo(0.12, 9);
    expect(w[at(0, 0)]).toEqual(uv[at(0, 0)]);
    // The right side's middle halfway out, the middle of the square some of the way, never past.
    expect(w[at(N - 1, 5)][0]).toBeCloseTo(0.115, 6);
    const mid = w[at(5, 5)];
    expect(mid[0]).toBeGreaterThan(0.05 + 1e-4);
    expect(mid[0]).toBeLessThan(0.065);
  });

  it('adds a handle back where it was on the outline as cut, and takes one away', () => {
    const hs = corners.map((q) => [q[0], q[1]] as [number, number]);
    let e = moveHandle(undefined, 'p', hs, 2, [0.14, 0.1]);
    // Halfway up the right side as it is drawn now (0.14 - 0.1 out at the top): was halfway up as cut.
    e = addHandle(e, 'p', hs, [0.12, 0.05]);
    expect(e.from).toHaveLength(5);
    expect(e.from[2][0]).toBeCloseTo(0.1, 4);
    expect(e.from[2][1]).toBeCloseTo(0.05, 4);
    const r = removeHandle(e, 'p', hs, 2)!;
    expect(r.from).toHaveLength(4);
    expect(removeHandle(undefined, 'p', hs, 1)).toBeNull();
  });
});

describe('a panel redrawn', () => {
  it('cuts and sews the garment to the piece as drawn, both sides, and the pattern draws it', () => {
    const plain: GarmentDraft = { garment: 'jacket', material: 'woven', trims: [] };
    const before = build(plain).model;
    const f = flatOf(before, 'frontL');
    const hs = panelHandles(f.uv, f.outline);
    expect(hs.length).toBeGreaterThanOrEqual(4);
    // Its lowest handle (a corner of the hem), down 3 cm.
    let h = 0;
    hs.forEach((q, i) => { if (q[1] < hs[h][1]) h = i; });
    expect(hs[h][1]).toBeCloseTo(box(f.uv).v0, 6);
    const entry = moveHandle(undefined, 'frontL', hs, h, [hs[h][0], hs[h][1] - 0.03]);
    const draft: GarmentDraft = { ...plain, outlines: [entry] };
    expect(clothSpecProblems({ garment: draft })).toEqual([]);
    const after = build(draft).model;
    expect(after.warnings ?? []).toEqual([]);
    const fl = flatOf(after, 'frontL'), fr = flatOf(after, 'frontR');
    expect(box(fl.uv).v0).toBeCloseTo(box(f.uv).v0 - 0.03, 3);
    // Its mirror image redrawn the same.
    expect(box(fr.uv).v0).toBeCloseTo(box(fl.uv).v0, 4);
    expect(fl.mirror ?? fr.mirror).toBeDefined();
    // The rest of it as it was: the back untouched.
    expect(flatOf(after, 'back').uv).toEqual(flatOf(before, 'back').uv);
    // Sewn from the piece as drawn: its rest lengths are its new flat ones (longer down there).
    const restSum = (m: ClothModel) => m.edgeRest.reduce((a, v) => a + v, 0);
    expect(restSum(after)).toBeGreaterThan(restSum(before));
    const n = garmentNode('g', 'g', draft, form);
    const piece = garmentPatternPieces([n], [form, n], undefined).pieces.find((p) => p.name === 'frontL')!;
    expect(box(piece.uv).v0).toBeCloseTo(box(fl.uv).v0, 6);
    expect(piece.edges?.length).toBe(piece.outline.length);
  }, 240_000);

  it('lines a redrawn panel as drawn: its lining cut from the piece so drawn', () => {
    const plain: GarmentDraft = { garment: 'jacket', material: 'woven', trims: [], lining: true };
    const before = build(plain).model;
    const f = flatOf(before, 'frontL');
    const hs = panelHandles(f.uv, f.outline);
    let h = 0;
    hs.forEach((q, i) => { if (q[1] < hs[h][1]) h = i; });
    const after = build({ ...plain, outlines: [moveHandle(undefined, 'frontL', hs, h, [hs[h][0], hs[h][1] - 0.03])] }).model;
    expect(after.warnings ?? []).toEqual([]);
    for (const p of ['lining_frontL', 'lining_frontR']) expect(box(flatOf(after, p).uv).v0, p).toBeLessThan(box(flatOf(before, p).uv).v0 - 0.02);
    expect(box(flatOf(after, 'lining_back').uv).v0).toBeCloseTo(box(flatOf(before, 'lining_back').uv).v0, 6);
  }, 240_000);

  it('one side alone when it is not mirrored, and says so of a name that is no panel', () => {
    const plain: GarmentDraft = { garment: 'jacket', material: 'woven', trims: [] };
    const f = flatOf(build(plain).model, 'frontL');
    const hs = panelHandles(f.uv, f.outline);
    const entry = { ...moveHandle(undefined, 'frontL', hs, 0, [hs[0][0], hs[0][1] + 0.02]), mirror: false };
    const m = build({ ...plain, outlines: [entry, { piece: 'yoke', from: [[0, 0], [1, 0]], to: [[0, 0], [1, 0]] }] }).model;
    expect(flatOf(m, 'frontL').mirror).toBeUndefined();
    expect(flatOf(m, 'frontR').mirror).toBeUndefined();
    expect(m.warnings?.some((w) => w.startsWith("outlines[1].piece 'yoke' names no panel"))).toBe(true);
  }, 240_000);
});

describe('a piece sewn on redrawn', () => {
  const list: GarmentAttachment[] = [
    { name: 'a', outline: [[0, 0], [0.1, 0], [0.1, 0.1], [0, 0.1]], sewn: [2, 3], along: 'hem', joins: [{ a: [0, 1], b: [1, 2], with: 'b' }] },
    { name: 'b', outline: [[0, 0], [0.1, 0], [0.1, 0.1], [0, 0.1]], sewn: [0, 1], along: 'hem', joins: [{ a: [2, 3], b: [3, 0], with: 'a' }] },
  ];
  it('keeps its sewing on the same points when a point is put in or taken out', () => {
    const added = insertOutlinePoint(list, 0, [0.1, 0.05]);
    expect(added[0].outline).toHaveLength(5);
    expect(added[0].outline[2]).toEqual([0.1, 0.05]);
    expect(added[0].sewn).toEqual([3, 4]);
    expect(added[0].joins![0].a).toEqual([0, 1]);
    // b's join with a refers to a's points 3 and 0: now 4 and 0.
    expect(added[1].joins![0].b).toEqual([4, 0]);
    const back = removeOutlinePoint(added, 0, 2);
    expect(back[0].outline).toEqual(list[0].outline);
    expect(back[0].sewn).toEqual([2, 3]);
    expect(back[1].joins![0].b).toEqual([3, 0]);
  });
});

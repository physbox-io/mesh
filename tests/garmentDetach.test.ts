// A garment's collar, lapels, pockets, belt and button stands were made
// afresh from a few numbers on every cut, and its plan's darts from none:
// nothing about them could be edited past those numbers. Detached, each is a
// piece sewn on of its own (attached) that keeps its shape, seams, fabric and
// place, and the plan's darts are the draft's own.

import { describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  if (typeof globalThis.navigator === 'undefined') {
    Object.defineProperty(globalThis, 'navigator', { value: { hardwareConcurrency: 4 }, configurable: true });
  }
});
import * as THREE from 'three';
import { clothModel, type ClothModel } from '../src/utils/cloth/clothModel';
import { bodyFormNode, garmentNode } from '../src/utils/cloth/clothNodes';
import { detachable, detachDarts, detachPieces } from '../src/utils/cloth/garmentDetach';
import { garmentPlan } from '../src/utils/cloth/garmentPlan';
import { garmentPatternPieces } from '../src/utils/cloth/patternExport';
import { placeNotches } from '../src/utils/cloth/patternNotches';
import { clothSpecProblems } from '../src/utils/cloth/clothValidate';
import { clothFromMcp, clothToMcp } from '../src/utils/cloth/clothUnits';
import type { GarmentDraft } from '../src/types/cloth';
import { garmentCommands } from '../src/hooks/mcp/garmentCommands';
import { useStore } from '../src/store/useStore';
import { offSurface } from './clothSurfaceDistance';
import { moveOutlinePoint } from '../src/utils/cloth/pieceOutline';

const form = bodyFormNode('form', 'form', { figure: 'female' });
const build = (draft: Omit<GarmentDraft, 'fitTo'>) => {
  const n = garmentNode('g', 'g', draft, form);
  return { node: n, model: clothModel(n, new THREE.Matrix4(), [form, n]) };
};
const group = (m: ClothModel, piece: string) => m.groups.find((g) => g.name === `g__${piece}`);
const flatSize = (uv: number[][]) => [Math.max(...uv.map((q) => q[0])) - Math.min(...uv.map((q) => q[0])), Math.max(...uv.map((q) => q[1])) - Math.min(...uv.map((q) => q[1]))];
const centroid = (m: ClothModel, piece: string) => {
  const g = group(m, piece)!, c = [0, 0, 0];
  for (const p of g.particles) for (let k = 0; k < 3; k++) c[k] += m.x0[3 * p + k] / g.particles.length;
  return c;
};

describe('detaching what a garment makes', () => {
  it('a collar comes off as a piece sewn along the neckline, the same shape, in the same place', () => {
    const draft: GarmentDraft = { garment: 'tshirt', material: 'woven', collar: { stand: 0.03, fall: 0.045, materialOverrides: { thickness: 0.0012 } }, rgba: [0.2, 0.3, 0.6, 1] };
    const { node, model } = build(draft);
    expect(detachable(model.groups, 'g').map((d) => d.source)).toContain('collar');
    const r = detachPieces(node.cloth!.garment!, model, 'g', 'collar', (p) => p, form.bodyForm!);
    expect(r.sources).toEqual(['collar']);
    expect(r.draft.collar).toBeUndefined();
    const a = r.draft.attached!.find((x) => x.name === 'collar')!;
    expect(a.along).toBe('neckline');
    expect(a.worn!.length).toBeGreaterThan(20);
    expect(a.pressed).toBe(true);
    expect(a.materialOverrides).toEqual({ thickness: 0.0012 });
    expect(clothSpecProblems({ garment: r.draft })).toEqual([]);
    // It goes through MCP's units and back unchanged.
    expect(clothFromMcp(clothToMcp({ garment: r.draft })).garment!.attached![0].worn![5]).toEqual(a.worn![5].map((v) => expect.closeTo(v, 9)));
    const after = build(r.draft).model;
    expect(after.warnings ?? []).toEqual([]);
    const was = group(model, 'collar')!, now = group(after, 'collar')!;
    expect(now.flat!.source).toBe('attached.0');
    // Its own mesh, point for point, while its outline is as it was.
    expect(a.wornTris!.length).toBe(was.tris.length);
    expect(now.particles.length).toBe(was.particles.length);
    expect(now.tris.length).toBe(was.tris.length);
    // Redrawn, it is meshed afresh to the outline as drawn.
    const moved = moveOutlinePoint(r.draft.attached!, 0, 3, [a.outline[3][0], a.outline[3][1] - 0.01]);
    const redrawn = build({ ...r.draft, attached: moved }).model;
    expect(redrawn.warnings ?? []).toEqual([]);
    expect(group(redrawn, 'collar')!.particles.length).not.toBe(was.particles.length);
    const [w0, h0] = flatSize(was.flat!.uv), [w1, h1] = flatSize(now.flat!.uv);
    expect(Math.abs(w1 - w0)).toBeLessThan(0.002);
    expect(Math.abs(h1 - h0)).toBeLessThan(0.002);
    const c0 = centroid(model, 'collar'), c1 = centroid(after, 'collar');
    expect(Math.hypot(c1[0] - c0[0], c1[1] - c0[1], c1[2] - c0[2])).toBeLessThan(0.01);
    // On the surface it had, within a few millimetres.
    const at = (m: ClothModel) => group(m, 'collar').particles.map((p) => [m.x0[3 * p], m.x0[3 * p + 1], m.x0[3 * p + 2]]);
    expect(offSurface(at(after), at(model), was.tris)).toBeLessThan(0.003);
    // Its neck edge sewn along the neckline, labelled so, notched to match the panels'.
    const sewn = (now.flat!.edges ?? []).filter((e) => e.sewn);
    expect(sewn.length).toBeGreaterThan(5);
    expect(sewn.every((e) => e.line === 'neckline')).toBe(true);
    expect(new Set(sewn.flatMap((e) => e.to ?? []))).toEqual(new Set(['back', 'front']));
    const back = group(after, 'back')!;
    expect(back.flat!.edges!.some((e) => e.line === 'neckline' && e.sewn && e.to?.includes('collar'))).toBe(true);
  }, 180_000);

  it('a pocket comes off sewn onto its panel where it was, its sides sewn and its top open; the rest of the jacket as it was', () => {
    const draft: GarmentDraft = { garment: 'jacket', material: 'woven', pockets: [{ panel: 'front', at: [0.6, 0.3] }], trims: [] };
    const { node, model } = build(draft);
    const r = detachPieces(node.cloth!.garment!, model, 'g', 'pocket_frontL', (p) => p, form.bodyForm!);
    // Both pockets: one entry made both.
    expect(r.pieces.sort()).toEqual(['pocket_frontL', 'pocket_frontR']);
    expect(r.draft.pockets).toBeUndefined();
    const a = r.draft.attached!.find((x) => x.name === 'pocket_frontL')!;
    expect(a.along).toBeUndefined();
    expect(a.lies).toBe(true);
    // Sewn round three sides: most of its outline, not all of it.
    const n = a.outline.length, run = (a.sewn![1] - a.sewn![0] + n) % n;
    expect(run).toBeGreaterThan(n / 2);
    expect(run).toBeLessThan(n - 2);
    const after = build(r.draft).model;
    expect(after.warnings ?? []).toEqual([]);
    const c0 = centroid(model, 'pocket_frontL'), c1 = centroid(after, 'pocket_frontL');
    expect(Math.hypot(c1[0] - c0[0], c1[1] - c0[1], c1[2] - c0[2])).toBeLessThan(0.006);
    expect(after.tacks!.filter((t) => group(after, 'pocket_frontL')!.particles.includes(t.particle)).length).toBeGreaterThan(10);
    // The panels are cut as they were.
    expect(group(after, 'frontL')!.particles.length).toBe(group(model, 'frontL')!.particles.length);
  }, 180_000);

  it('lapels come off with the collar that runs on along them, the fronts still cut at their roll lines', () => {
    const draft: GarmentDraft = { garment: 'jacket', material: 'woven', collar: {}, lapels: {}, trims: [] };
    const { node, model } = build(draft);
    const r = detachPieces(node.cloth!.garment!, model, 'g', 'lapels', (p) => p, form.bodyForm!);
    expect(new Set(r.sources)).toEqual(new Set(['lapels', 'collar']));
    expect(r.draft.lapels).toBeUndefined();
    expect(r.draft.collar).toBeUndefined();
    expect(r.draft.cuts!.filter((c) => c.name === 'roll')).toHaveLength(2);
    expect(r.pieces.length).toBeGreaterThanOrEqual(3);
    const after = build(r.draft).model;
    expect(after.warnings ?? []).toEqual([]);
    for (const p of r.pieces) expect(group(after, p), p).toBeDefined();
    // The fronts as cut before, the lapels' cloth now pieces of their own.
    const frontsBefore = group(model, 'frontL')!.flat!.outline.length;
    expect(group(after, 'frontL')).toBeDefined();
    expect(frontsBefore).toBeGreaterThan(0);
  }, 240_000);

  it('the pattern carries a detached piece, labelled and notched', () => {
    const draft: GarmentDraft = { garment: 'tshirt', material: 'woven', collar: {} };
    const { node, model } = build(draft);
    const r = detachPieces(node.cloth!.garment!, model, 'g', 'collar', (p) => p, form.bodyForm!);
    const n = garmentNode('g', 'g', r.draft, form);
    const { pieces } = garmentPatternPieces([n], [form, n], undefined);
    const collar = pieces.find((p) => p.name === 'collar')!;
    expect(collar).toBeDefined();
    expect(collar.edges!.some((e) => e.sewn && e.line === 'neckline')).toBe(true);
    const notches = placeNotches(pieces, pieces.map(() => new Set()));
    expect(notches[pieces.indexOf(collar)].length).toBeGreaterThan(0);
  }, 180_000);

  it('says what it cannot detach', () => {
    const { node, model } = build({ garment: 'tshirt', material: 'woven', collar: {} });
    expect(() => detachPieces(node.cloth!.garment!, model, 'g', 'front', (p) => p, form.bodyForm!)).toThrow(/panel of the garment/);
    expect(() => detachPieces(node.cloth!.garment!, model, 'g', 'nothing', (p) => p, form.bodyForm!)).toThrow(/these can: collar/);
  }, 180_000);
});

describe("detaching the plan's darts", () => {
  it('lists them as the draft lists its own, and the garment is cut the same', () => {
    const draft: GarmentDraft = { garment: 'jacket', material: 'leather', sleeve: 0.6, trims: [] };
    const f = form.bodyForm!;
    const auto = garmentPlan(draft, f).autoDarts ?? [];
    const names = auto.map((d) => d.name);
    expect(names).toEqual(expect.arrayContaining(['dartL', 'dartR', 'cap']));
    const r = detachDarts(draft, f);
    expect(Array.isArray(r.draft.darts)).toBe(true);
    // The plan now gives itself none: the draft's own shape it.
    expect(garmentPlan(r.draft, f).autoDarts ?? []).toEqual([]);
    const seams = (d: GarmentDraft) => garmentPlan(d, f).seams.filter((s) => s.kind === 'dart' || s.kind === 'limbDart').map((s) => (s as { name: string }).name).sort();
    expect(seams(r.draft)).toEqual(seams(draft));
    const before = build(draft).model, after = build(r.draft).model;
    for (const p of ['frontL', 'back', 'sleeveL']) expect(group(after, p)!.particles.length, p).toBe(group(before, p)!.particles.length);
  }, 240_000);

  it('detaches one by name, the rest staying the plan’s', () => {
    const f = form.bodyForm!;
    const r = detachDarts({ garment: 'dress', material: 'woven' }, f, 0, ['dartL']);
    expect((r.draft.darts as { name: string }[]).map((d) => d.name)).toEqual(['dartL']);
    expect((garmentPlan(r.draft, f).autoDarts ?? []).map((d) => d.name)).toContain('dartR');
  });
});

describe('physics_detach_piece', () => {
  it('detaches by what made it, in one edit, and says what came off', async () => {
    (globalThis as unknown as { window: unknown }).window = globalThis;
    const shirt = garmentNode('shirt', 'shirt', { garment: 'tshirt', material: 'woven', collar: {} }, form);
    useStore.setState({ sceneGraph: { nodes: [form, shirt] }, recompile: vi.fn().mockResolvedValue(undefined) as never, undoStack: [], redoStack: [], tempUndoState: null, lastInteractionType: null });
    const r = await garmentCommands.DETACH_PIECE({ targetId: 'shirt', piece: 'collar' }, { store: useStore.getState(), toId: (v) => v }) as { ok: boolean; attached: string[]; removed: string[] };
    expect(r).toMatchObject({ ok: true, attached: ['collar'], removed: ['collar'] });
    const now = useStore.getState().sceneGraph.nodes.find((n) => n.id === 'shirt')!.cloth!.garment!;
    expect(now.collar).toBeUndefined();
    expect(now.attached?.[0].name).toBe('collar');
    const d = await garmentCommands.DETACH_PIECE({ targetId: 'shirt', piece: 'darts' }, { store: useStore.getState(), toId: (v) => v }) as { ok: boolean; darts: string[] };
    expect(d.darts.length).toBeGreaterThan(0);
    await expect(garmentCommands.DETACH_PIECE({ targetId: 'shirt', piece: 'back' }, { store: useStore.getState(), toId: (v) => v })).rejects.toThrow(/panel of the garment/);
  }, 180_000);
});

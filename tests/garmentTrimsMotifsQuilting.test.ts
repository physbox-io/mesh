import { describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  (globalThis as { navigator?: unknown }).navigator ??= { hardwareConcurrency: 2 };
});

import * as THREE from 'three';
import { bodyFormNode, garmentNode } from '../src/utils/cloth/clothNodes';
import { clothModel } from '../src/utils/cloth/clothModel';
import { clothFromMcp, clothToMcp } from '../src/utils/cloth/clothUnits';
import { clothSpecProblems, MOTIF_KINDS, QUILTING_PATTERNS, TRIM_KINDS } from '../src/utils/cloth/clothValidate';
import { motifOutline } from '../src/utils/cloth/garmentMotifs';
import { quiltProfile } from '../src/utils/cloth/garmentQuilting';
import { clothRun } from './clothSimHarness';
import type { ClothSpec, GarmentDraft, TrimKind } from '../src/types/cloth';
import type { SceneNode } from '../src/types/scene';

const form = bodyFormNode('form', 'form', { figure: 'female' });

function buildGarment(draft: GarmentDraft, layer = 0) {
  const node = garmentNode('g', 'g', draft, form, layer);
  return clothModel(node, new THREE.Matrix4(), [form, node]);
}

describe('Item 9: expanded trim kinds, area scatter, and placed motifs', () => {
  it('supports all 16 TrimKinds with valid defaults and placement', () => {
    const newKinds: TrimKind[] = ['sequin', 'rhinestone', 'pearl', 'eyelet', 'hook', 'pompom', 'tassel', 'piping', 'ribbon'];
    for (const k of newKinds) expect(TRIM_KINDS).toContain(k);

    const trims = newKinds.map((kind) => ({ kind, along: 'hem' as const, spacing: 0.05 }));
    const draft: GarmentDraft = { garment: 'tshirt', fitTo: 'form', trims };
    expect(clothSpecProblems({ garment: draft })).toEqual([]);

    const model = buildGarment(draft);
    const placedKinds = new Set(model.groups.flatMap((g) => (g.trims ?? []).map((t) => t.kind)));
    for (const k of newKinds) {
      expect(placedKinds.has(k), `expected trim kind '${k}' to be placed`).toBe(true);
    }
  });

  it('scatters trims deterministically in flat UV space with no overlaps and panel/z filtering', () => {
    const spacing = 0.032;
    const draft: GarmentDraft = {
      garment: 'dress',
      fitTo: 'form',
      trims: [{
        kind: 'sequin',
        size: 0.006,
        scatter: { on: 'front', count: 40, spacing, seed: 42, jitter: 0.8 },
      }],
    };
    const m1 = buildGarment(draft);
    const m2 = buildGarment(draft);
    const mDiff = buildGarment({
      ...draft,
      trims: [{ kind: 'sequin', size: 0.006, scatter: { on: 'front', count: 40, spacing, seed: 99, jitter: 0.8 } }],
    });

    const frontGroups1 = m1.groups.filter((g) => g.name.includes('front'));
    const backGroups1 = m1.groups.filter((g) => g.name.includes('back'));
    const frontTrims1 = frontGroups1.flatMap((g) => g.trims ?? []);
    const frontTrims2 = m2.groups.filter((g) => g.name.includes('front')).flatMap((g) => g.trims ?? []);
    const backTrims1 = backGroups1.flatMap((g) => g.trims ?? []);

    // Only placed on requested 'front' panels, none on 'back'.
    expect(frontTrims1.length).toBeGreaterThan(10);
    expect(frontTrims1.length).toBeLessThanOrEqual(40);
    expect(backTrims1.length).toBe(0);

    // Deterministic for the same seed.
    expect(frontTrims1).toEqual(frontTrims2);

    // Different seed produces different placement.
    const frontTrimsDiff = mDiff.groups.filter((g) => g.name.includes('front')).flatMap((g) => g.trims ?? []);
    expect(frontTrimsDiff.length).toBeGreaterThan(10);
    expect(frontTrimsDiff[0].bary).not.toEqual(frontTrims1[0].bary);

    // Every scattered trim has valid barycentric weights and pairwise UV distance >= spacing.
    for (const grp of frontGroups1) {
      const uvs = grp.flat!.uv;
      const pts: [number, number][] = [];
      for (const tr of grp.trims ?? []) {
        expect(tr.tri).toBeDefined();
        expect(tr.bary).toBeDefined();
        const [b0, b1, b2] = tr.bary!;
        expect(b0 + b1 + b2).toBeCloseTo(1, 5);
        expect(b0).toBeGreaterThanOrEqual(-1e-6);
        expect(b1).toBeGreaterThanOrEqual(-1e-6);
        expect(b2).toBeGreaterThanOrEqual(-1e-6);
        const [i0, i1, i2] = tr.tri!;
        const u = b0 * uvs[i0][0] + b1 * uvs[i1][0] + b2 * uvs[i2][0];
        const v = b0 * uvs[i0][1] + b1 * uvs[i1][1] + b2 * uvs[i2][1];
        pts.push([u, v]);
      }
      for (let i = 0; i < pts.length; i++) {
        for (let j = i + 1; j < pts.length; j++) {
          const d = Math.hypot(pts[i][0] - pts[j][0], pts[i][1] - pts[j][1]);
          expect(d).toBeGreaterThanOrEqual(spacing - 1e-5);
        }
      }
    }

    // Height-band z filtering keeps all scattered trims inside [zMin, zMax].
    const zBand: [number, number] = [1.05, 1.25];
    const mZ = buildGarment({
      garment: 'dress',
      fitTo: 'form',
      trims: [{ kind: 'pearl', scatter: { on: 'front', spacing: 0.03, seed: 7, z: zBand } }],
    });
    let zChecked = 0;
    for (const grp of mZ.groups) {
      for (const tr of grp.trims ?? []) {
        if (!tr.tri || !tr.bary) continue;
        const p = [0, 1, 2].map((k) => mZ.x0[3 * grp.particles[tr.tri![k]] + 2]);
        const z = tr.bary[0] * p[0] + tr.bary[1] * p[1] + tr.bary[2] * p[2];
        expect(z).toBeGreaterThanOrEqual(zBand[0] - 0.01);
        expect(z).toBeLessThanOrEqual(zBand[1] + 0.01);
        zChecked++;
      }
    }
    expect(zChecked).toBeGreaterThan(5);
  });

  it('scatters trims and places motifs on a flat ClothPiece', () => {
    const pieceNode: SceneNode = {
      id: 'flag',
      name: 'flag',
      pos: [0, 0, 1],
      geoms: [],
      cloth: {
        material: 'woven',
        spacing: 0.04,
        pieces: [{
          name: 'panel',
          edges: [
            { id: 'bottom', pts: [[0, 0], [0.4, 0]] },
            { id: 'right', pts: [[0.4, 0], [0.4, 0.3]] },
            { id: 'top', pts: [[0.4, 0.3], [0, 0.3]] },
            { id: 'left', pts: [[0, 0.3], [0, 0]] },
          ],
          trims: [{ kind: 'rhinestone', scatter: { count: 15, spacing: 0.04, seed: 5 } }],
          motifs: [{ name: 'emblem', kind: 'star', at: [0.2, 0.15], size: 0.08, raised: 0.004 }],
        }],
      },
    };
    expect(clothSpecProblems(pieceNode.cloth)).toEqual([]);
    const model = clothModel(pieceNode, new THREE.Matrix4(), [pieceNode]);
    const baseGroup = model.groups.find((g) => g.name === 'flag__panel');
    const motifGroup = model.groups.find((g) => g.name === 'flag__emblem');
    expect(baseGroup?.trims?.length).toBeGreaterThan(5);
    expect(motifGroup).toBeDefined();
    expect(motifGroup!.particles.length).toBeGreaterThan(5);
    expect(model.tacks!.length).toBe(motifGroup!.particles.length);
  });

  it('builds all 8 MotifKinds cleanly and settles placed motifs in XPBD with 0 crossings', async () => {
    for (const kind of MOTIF_KINDS) {
      const poly = motifOutline(kind, 0.06, 15);
      expect(poly.length).toBeGreaterThanOrEqual(4);
      for (const [u, v] of poly) {
        expect(Number.isFinite(u) && Number.isFinite(v)).toBe(true);
      }
    }

    const shirt = garmentNode('shirt', 'shirt', {
      garment: 'tshirt',
      motifs: [
        { name: 'chest_star', kind: 'star', on: 'front', at: { z: 'bust', x: 0.06 }, size: 0.055, raised: 0.003, mirror: true, rgba: [0.95, 0.8, 0.2, 1] },
        { name: 'back_crest', kind: 'crest', on: 'back', at: { z: 'bust', x: 0, back: true }, size: 0.07, rotation: 10 },
      ],
    }, form, 0);

    const run = await clothRun([form, shirt]);
    const model = run.models[0];
    const starL = model.groups.find((g) => g.name === 'shirt__chest_star_L');
    const starR = model.groups.find((g) => g.name === 'shirt__chest_star_R');
    const crest = model.groups.find((g) => g.name === 'shirt__back_crest');
    expect(starL).toBeDefined();
    expect(starR).toBeDefined();
    expect(crest).toBeDefined();

    // 0 crossings at build and after XPBD settling.
    expect(run.crossings().length).toBe(0);
    run.run(0.5);
    expect(run.crossings().length).toBe(0);
  }, 30000);
});

describe('Item 11: volume between layers (quilting puff)', () => {
  it('computes smooth quilting cell profiles (0 on stitch lines, 1 at chamber centers)', () => {
    const s = 0.08;
    // Channel: v = 0 -> 0, v = s/2 -> 1
    expect(quiltProfile(0.03, 0, 'channel', s)).toBeCloseTo(0, 6);
    expect(quiltProfile(0.03, s * 0.5, 'channel', s)).toBeCloseTo(1, 6);

    // Box / grid: stitch lines at u=0 or v=0 -> 0, center (s/2, s/2) -> 1
    for (const pat of ['box', 'grid'] as const) {
      expect(quiltProfile(0, s * 0.5, pat, s)).toBeCloseTo(0, 6);
      expect(quiltProfile(s * 0.5, 0, pat, s)).toBeCloseTo(0, 6);
      expect(quiltProfile(s * 0.5, s * 0.5, pat, s)).toBeCloseTo(1, 6);
    }

    // Diamond: u+v = 0 -> 0, center u = s*sqrt(2)/2, v = 0 -> 1
    expect(quiltProfile(0, 0, 'diamond', s)).toBeCloseTo(0, 6);
    expect(quiltProfile(s * Math.SQRT2 * 0.5, 0, 'diamond', s)).toBeCloseTo(1, 6);
  });

  it('builds diamond quilting puff with auto-backing, stitch trims, 0 crossings, and holds chamber volume in XPBD', async () => {
    const puff = 0.015;
    const jacket = garmentNode('puffer', 'puffer', {
      garment: 'jacket',
      sleeve: 0,
      material: 'ripstop',
      quilting: { pattern: 'diamond', spacing: 0.09, puff, stitch: true },
    }, form, 0);

    const run = await clothRun([form, jacket]);
    const model = run.models[0];

    // Auto-created inner lining pieces + quilting stitch trims.
    const liningGroups = model.groups.filter((g) => g.role === 'lining');
    expect(liningGroups.length).toBeGreaterThan(0);
    const stitchCount = model.groups.reduce((acc, g) => acc + (g.trims ?? []).filter((t) => t.kind === 'stitch').length, 0);
    expect(stitchCount).toBeGreaterThan(20);

    // Tacks span both tight stitch lines (~thickness) and puffed chamber centers (~thickness + puff).
    const negOffsets = (model.tacks ?? []).map((tk) => -tk.offset).filter((d) => d > 0);
    expect(negOffsets.length).toBeGreaterThan(20);
    const minSep = Math.min(...negOffsets);
    const maxSep = Math.max(...negOffsets);
    expect(minSep).toBeLessThan(0.004);
    expect(maxSep).toBeGreaterThan(puff * 0.75);

    // 0 crossings before and after XPBD settling.
    expect(run.crossings().length).toBe(0);
    run.run(0.3);
    expect(run.crossings().length).toBe(0);

    // Verify puffed chambers still hold their volume over stitch lines after XPBD settles.
    const pos = run.sim.x;
    const chamberSeps: number[] = [];
    const stitchSeps: number[] = [];
    for (const tk of model.tacks ?? []) {
      const targetOff = -tk.offset;
      if (targetOff <= 0) continue;
      const p = tk.particle;
      const [a, b, c] = tk.tri;
      const [w0, w1, w2] = tk.bary;
      const sx = w0 * pos[3 * a] + w1 * pos[3 * b] + w2 * pos[3 * c];
      const sy = w0 * pos[3 * a + 1] + w1 * pos[3 * b + 1] + w2 * pos[3 * c + 1];
      const sz = w0 * pos[3 * a + 2] + w1 * pos[3 * b + 2] + w2 * pos[3 * c + 2];
      const dist = Math.hypot(pos[3 * p] - sx, pos[3 * p + 1] - sy, pos[3 * p + 2] - sz);
      if (targetOff > puff * 0.65) chamberSeps.push(dist);
      else if (targetOff < 0.003) stitchSeps.push(dist);
    }
    expect(chamberSeps.length).toBeGreaterThan(5);
    expect(stitchSeps.length).toBeGreaterThan(5);
    const meanChamber = chamberSeps.reduce((a, b) => a + b, 0) / chamberSeps.length;
    const meanStitch = stitchSeps.reduce((a, b) => a + b, 0) / stitchSeps.length;
    expect(meanChamber - meanStitch).toBeGreaterThan(puff * 0.5);
  }, 60000);

  it('supports channel quilting with explicit lining and 0 crossings in XPBD', async () => {
    const puff = 0.016;
    const vest = garmentNode('vest', 'vest', {
      garment: 'jacket',
      sleeve: 0,
      lining: true,
      quilting: { pattern: 'channel', spacing: 0.09, puff, stitch: false },
    }, form, 0);

    const run = await clothRun([form, vest]);
    const model = run.models[0];
    // stitch: false -> no quilting stitch trims emitted.
    const stitchCount = model.groups.reduce((acc, g) => acc + (g.trims ?? []).filter((t) => t.kind === 'stitch').length, 0);
    expect(stitchCount).toBe(0);
    expect(run.crossings().length).toBe(0);
    run.run(0.3);
    expect(run.crossings().length).toBe(0);
  }, 60000);
});

describe('MCP unit conversion and validation for trims scatter, motifs, and quilting', () => {
  it('round-trips lengths in mm <-> m while preserving unitless fields', () => {
    const mcpSpec = {
      garment: {
        garment: 'jacket',
        trims: [{
          kind: 'sequin',
          size: 6,
          scatter: { on: 'front', count: 50, spacing: 25, seed: 12, jitter: 0.7, z: [1000, 1300] },
        }],
        motifs: [{
          name: 'crest',
          kind: 'crest',
          at: { z: 'bust', dz: -20, x: 60 },
          size: 70,
          rotation: 15,
          raised: 4,
          mirror: true,
        }],
        quilting: { pattern: 'diamond', spacing: 80, puff: 15, stitch: true, panels: ['front'] },
      },
    } as unknown as ClothSpec;

    const stored = clothFromMcp(mcpSpec);
    expect(stored.garment!.trims![0].size).toBeCloseTo(0.006, 6);
    expect(stored.garment!.trims![0].scatter).toEqual({
      on: 'front', count: 50, spacing: 0.025, seed: 12, jitter: 0.7, z: [1.0, 1.3],
    });
    expect(stored.garment!.motifs![0]).toEqual({
      name: 'crest', kind: 'crest', at: { z: 'bust', dz: -0.02, x: 0.06 }, size: 0.07, rotation: 15, raised: 0.004, mirror: true,
    });
    expect(stored.garment!.quilting).toEqual({
      pattern: 'diamond', spacing: 0.08, puff: 0.015, stitch: true, panels: ['front'],
    });
    expect(clothToMcp(stored)).toEqual(mcpSpec);
  });

  it('rejects invalid scatter, motif, and quilting fields with clear messages', () => {
    expect(QUILTING_PATTERNS).toEqual(['diamond', 'channel', 'box', 'grid']);
    const problems = clothSpecProblems({
      garment: {
        garment: 'jacket',
        trims: [{ kind: 'sequin', scatter: { count: -3, spacing: 0, jitter: 1.5, z: [1] } }],
        motifs: [{ kind: 'triangle', size: -0.02, raised: -0.01 }],
        quilting: { pattern: 'hex', spacing: -0.05, puff: -0.01 },
      },
    });
    for (const prefix of [
      'cloth.garment.trims[0].scatter.count',
      'cloth.garment.trims[0].scatter.spacing',
      'cloth.garment.trims[0].scatter.jitter',
      'cloth.garment.trims[0].scatter.z',
      'cloth.garment.motifs[0].kind',
      'cloth.garment.motifs[0].at',
      'cloth.garment.motifs[0].size',
      'cloth.garment.motifs[0].raised',
      'cloth.garment.quilting.pattern',
      'cloth.garment.quilting.spacing',
      'cloth.garment.quilting.puff',
    ]) {
      expect(problems.some((p) => p.startsWith(prefix)), `expected error for ${prefix}, got: ${problems.join('; ')}`).toBe(true);
    }
  });
});

// Anisotropic fabric stretch (warp / weft / bias) and per-piece grain angle:
// directional stiffness scaling, solver elongation under load, garment
// propagation, and tilted grain arrows on exported sewing patterns.

import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import type { ClothSpec, GarmentDraft } from '../src/types/cloth';
import type { SceneNode } from '../src/types/scene';
import { CLOTH_MATERIALS } from '../src/utils/cloth/clothMesh';
import { anisotropicEdgeScale, normalizeSceneFabric } from '../src/utils/cloth/clothFabrics';
import { clothModel } from '../src/utils/cloth/clothModel';
import { clampBodyForm } from '../src/utils/cloth/bodyForm';
import { bodyFormNode, garmentNode } from '../src/utils/cloth/clothNodes';
import { piecesFromModel } from '../src/utils/cloth/patternExport';
import { layoutPattern, patternSvg } from '../src/utils/cloth/patternSvg';
import { clothSpecProblems } from '../src/utils/cloth/clothValidate';
import { clothRun } from './clothSimHarness';

function flatSheetNode(name: string, w: number, h: number, spec: Partial<ClothSpec>, pieceGrain?: number): SceneNode {
  return {
    id: name,
    name,
    type: 'body',
    pos: [0, 0, 0],
    quat: [1, 0, 0, 0],
    geoms: [],
    cloth: {
      material: 'woven',
      spacing: 0.05,
      sewTime: 0,
      selfCollide: false,
      pieces: [
        {
          name: 'sheet',
          edges: [
            { id: 'bottom', pts: [[0, 0], [w, 0]] },
            { id: 'right', pts: [[w, 0], [w, h]] },
            { id: 'top', pts: [[w, h], [0, h]] },
            { id: 'left', pts: [[0, h], [0, 0]] },
          ],
          placement: { kind: 'plane', origin: [0, 0, 1.5], uAxis: [1, 0, 0], vAxis: [0, 0, 1] },
          ...(pieceGrain !== undefined ? { grain: pieceGrain } : {}),
        },
      ],
      ...spec,
    },
  };
}

describe('anisotropicEdgeScale', () => {
  it('returns 1 for isotropic materials and zero-length edges', () => {
    expect(anisotropicEdgeScale({}, 1, 0, 0)).toBe(1);
    expect(anisotropicEdgeScale({ weftScale: 1, biasScale: 1 }, 1, 1, 30)).toBe(1);
    expect(anisotropicEdgeScale({ weftScale: 0.2, biasScale: 0.4 }, 0, 0, 45)).toBe(1);
  });

  it('matches warp (0°), weft (90°), bias (45°), and is π-periodic', () => {
    const mat = { weftScale: 0.25, biasScale: 0.5 };
    expect(anisotropicEdgeScale(mat, 0, 1, 0)).toBeCloseTo(1, 9);
    expect(anisotropicEdgeScale(mat, 0, -1, 0)).toBeCloseTo(1, 9);
    expect(anisotropicEdgeScale(mat, 1, 0, 0)).toBeCloseTo(0.25, 9);
    expect(anisotropicEdgeScale(mat, -1, 0, 0)).toBeCloseTo(0.25, 9);
    expect(anisotropicEdgeScale(mat, 1, 1, 0)).toBeCloseTo(0.5, 9);
    expect(anisotropicEdgeScale(mat, -1, 1, 0)).toBeCloseTo(0.5, 9);
  });

  it('defaults biasScale to 0.5 * (1 + weftScale) when omitted', () => {
    const mat = { weftScale: 0.4 };
    expect(anisotropicEdgeScale(mat, 1, 1, 0)).toBeCloseTo(0.7, 9);
  });

  it('rotates warp/weft/bias with grainDeg', () => {
    const mat = { weftScale: 0.25, biasScale: 0.5 };
    // grain = 90° swaps warp (+u) and weft (+v)
    expect(anisotropicEdgeScale(mat, 1, 0, 90)).toBeCloseTo(1, 9);
    expect(anisotropicEdgeScale(mat, 0, 1, 90)).toBeCloseTo(0.25, 9);
    expect(anisotropicEdgeScale(mat, 1, 1, 90)).toBeCloseTo(0.5, 9);

    // grain = 45° aligns warp with (+1, +1), weft with (+1, -1), bias with cardinals
    expect(anisotropicEdgeScale(mat, 1, 1, 45)).toBeCloseTo(1, 9);
    expect(anisotropicEdgeScale(mat, 1, -1, 45)).toBeCloseTo(0.25, 9);
    expect(anisotropicEdgeScale(mat, 0, 1, 45)).toBeCloseTo(0.5, 9);
    expect(anisotropicEdgeScale(mat, 1, 0, 45)).toBeCloseTo(0.5, 9);
  });

  it('clamps extreme negative/low combinations to a positive floor', () => {
    const mat = { weftScale: 0.1, biasScale: -5 };
    expect(anisotropicEdgeScale(mat, 1, 1, 0)).toBeGreaterThan(0);
    expect(anisotropicEdgeScale({ weftScale: 0.2, biasScale: 0.05 }, 1, 1, 0)).toBeCloseTo(0.05, 6);
  });

  it('populates physically grounded anisotropy on built-in fabrics', () => {
    // Knits are softer across the weft than wovens.
    expect(CLOTH_MATERIALS.rib.weftScale!).toBeLessThan(CLOTH_MATERIALS.woven.weftScale!);
    expect(CLOTH_MATERIALS.jersey.weftScale!).toBeLessThan(CLOTH_MATERIALS.woven.weftScale!);
    // Wovens give on the bias relative to warp.
    expect(CLOTH_MATERIALS.woven.biasScale!).toBeLessThan(0.6);
    expect(CLOTH_MATERIALS.silkCharmeuse.biasScale!).toBeLessThan(0.45);
    // Non-wovens / membranes remain isotropic.
    expect(CLOTH_MATERIALS.leather.weftScale).toBeUndefined();
    expect(CLOTH_MATERIALS.shadeCloth.weftScale).toBeUndefined();
  });
});

describe('clothModel anisotropic edgeStiffness on flat sheets', () => {
  const classifyEdges = (grain?: number, pieceGrain?: number) => {
    const node = flatSheetNode('aniso', 0.2, 0.2, {
      materialOverrides: { weftScale: 0.25, biasScale: 0.5 },
      ...(grain !== undefined ? { grain } : {}),
    }, pieceGrain);
    const m = clothModel(node, new THREE.Matrix4(), [node]);
    const uv = m.groups[0].flat!.uv;
    const horiz: number[] = [], vert: number[] = [], diagPos: number[] = [], diagNeg: number[] = [];
    for (let k = 0; k < m.edges.length; k += 2) {
      const a = m.edges[k], b = m.edges[k + 1];
      const du = uv[b][0] - uv[a][0], dv = uv[b][1] - uv[a][1];
      const ang = Math.atan2(Math.abs(dv), Math.abs(du)) * (180 / Math.PI);
      const s = m.edgeStiffness![k / 2];
      if (ang < 10) horiz.push(s);
      else if (ang > 80) vert.push(s);
      else if (Math.abs(ang - 45) < 15) {
        if (du * dv > 0) diagPos.push(s);
        else diagNeg.push(s);
      }
    }
    const mean = (arr: number[]) => arr.reduce((a, b) => a + b, 0) / Math.max(1, arr.length);
    return { horiz: mean(horiz), vert: mean(vert), diagPos: mean(diagPos), diagNeg: mean(diagNeg), grain: m.groups[0].flat!.grain };
  };

  it('scales horizontal vs vertical edges at grain 0°, swaps at 90°, and rotates to diagonals at 45°', () => {
    const g0 = classifyEdges(0);
    expect(g0.vert).toBeGreaterThan(0.95);
    expect(g0.horiz).toBeLessThan(0.3);
    expect(g0.vert / g0.horiz).toBeGreaterThan(3.5);

    const g90 = classifyEdges(90);
    expect(g90.horiz).toBeGreaterThan(0.95);
    expect(g90.vert).toBeLessThan(0.3);
    expect(g90.horiz / g90.vert).toBeGreaterThan(3.5);
    expect(g90.grain).toBe(90);

    const g45 = classifyEdges(45);
    expect(g45.horiz).toBeCloseTo(0.5, 1);
    expect(g45.vert).toBeCloseTo(0.5, 1);
    expect(g45.diagPos).toBeGreaterThan(0.85);
    expect(g45.diagNeg).toBeLessThan(0.4);
    expect(g45.grain).toBe(45);

    // Piece-level grain overrides spec.grain
    const override = classifyEdges(0, 90);
    expect(override.horiz).toBeGreaterThan(0.95);
    expect(override.vert).toBeLessThan(0.3);
    expect(override.grain).toBe(90);
  });
});

describe('anisotropic physics elongation under load', () => {
  const hangElongation = async (grain: number) => {
    const W = 0.2, H = 0.4;
    const node = flatSheetNode('strip', W, H, {
      material: 'spandex',
      materialOverrides: {
        arealDensity: 1.5,
        young: 35000,
        thickness: 0.001,
        bending: false,
        weftScale: 0.12,
        biasScale: 0.25,
      },
      grain,
      ties: [{ piece: 'sheet', edge: 'top' }],
    });
    const r = await clothRun([node]);
    r.run(2.0);
    let minZ = Infinity, maxZ = -Infinity;
    for (let i = 0; i < r.sim.n; i++) {
      const z = r.sim.x[3 * i + 2];
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
    return (maxZ - minZ) - H;
  };

  it('stretches measurably more when loaded along soft weft (grain 90°) than stiff warp (grain 0°)', async () => {
    const stretchWarp = await hangElongation(0);
    const stretchWeft = await hangElongation(90);
    expect(stretchWarp).toBeGreaterThan(0);
    expect(stretchWeft).toBeGreaterThan(stretchWarp * 1.4);
  });
});

describe('garment pieceGrains, patternSvg, and validation', () => {
  it('propagates pieceGrains to FlatPattern, edgeStiffness, and tilted grain arrows in patternSvg', () => {
    const form = bodyFormNode('form', clampBodyForm({}));
    const baseDraft: GarmentDraft = { garment: 'skirt', fitTo: 'form', material: 'silkCharmeuse' };
    const biasDraft: GarmentDraft = { ...baseDraft, pieceGrains: { front: 45 } };
    const baseNode = garmentNode('skirt0', 'skirt0', baseDraft, form);
    const biasNode = garmentNode('skirt45', 'skirt45', biasDraft, form);

    const m0 = clothModel(baseNode, new THREE.Matrix4(), [form, baseNode]);
    const m45 = clothModel(biasNode, new THREE.Matrix4(), [form, biasNode]);

    const frontGroup = m45.groups.find((g) => g.name.includes('front'))!;
    const backGroup = m45.groups.find((g) => g.name.includes('back'))!;
    expect(frontGroup.flat?.grain).toBe(45);
    expect(backGroup.flat?.grain).toBeUndefined();

    // Edge stiffnesses changed on the bias-cut garment.
    const diffs = m45.edgeStiffness!.filter((s, i) => Math.abs(s - m0.edgeStiffness![i]) > 1e-4).length;
    expect(diffs).toBeGreaterThan(10);

    // Pattern layout and SVG render tilted grain arrow and bias label on front, vertical on back.
    const pieces = piecesFromModel(m45, 'skirt45', false);
    const layout = layoutPattern(pieces, { seamAllowanceMm: 10, fold: false });
    const frontLayout = layout.pieces.find((p) => p.name.includes('front'))!;
    const backLayout = layout.pieces.find((p) => p.name.includes('back'))!;
    expect(frontLayout.grain).toBeDefined();
    expect(frontLayout.grain!.angle).toBe(45);
    expect(Math.abs(frontLayout.grain!.x1 - frontLayout.grain!.x0)).toBeGreaterThan(20);
    expect(Math.abs(frontLayout.grain!.y1 - frontLayout.grain!.y0)).toBeGreaterThan(20);
    expect(backLayout.grain).toBeDefined();
    expect(backLayout.grain!.angle).toBeUndefined();
    expect(Math.abs(backLayout.grain!.x1 - backLayout.grain!.x0)).toBeLessThan(1e-6);

    const svg = patternSvg(pieces, 'bias skirt', { seamAllowanceMm: 10, fold: false });
    expect(svg).toContain('bias 45°');
    expect(svg).toContain('grain ↕');
  });

  it('validates pieceGrains, warns on unknown piece names, and supports weftScale/biasScale in scene fabrics', () => {
    expect(clothSpecProblems({ garment: { garment: 'skirt', pieceGrains: { front: 45 } } })).toEqual([]);
    expect(clothSpecProblems({ garment: { garment: 'skirt', pieceGrains: { front: 'bias' } } }).join(' ')).toMatch(/finite number/);
    expect(clothSpecProblems({ garment: { garment: 'skirt', pieceGrains: 45 } }).join(' ')).toMatch(/pieceGrains must be an object/);

    const form = bodyFormNode('form', clampBodyForm({}));
    const bad = garmentNode('bad', 'bad', { garment: 'skirt', fitTo: 'form', pieceGrains: { nonexistent: 45 } }, form);
    const m = clothModel(bad, new THREE.Matrix4(), [form, bad]);
    expect(m.warnings?.some((w) => w.includes("pieceGrains 'nonexistent' names no piece"))).toBe(true);

    const okFab = normalizeSceneFabric({ name: 'bias silk', base: 'silkCharmeuse', overrides: { weftScale: 0.7, biasScale: 0.3 } });
    expect('fabric' in okFab).toBe(true);
    const badFab = normalizeSceneFabric({ name: 'bad silk', base: 'silkCharmeuse', overrides: { weftScale: 0 } });
    expect('error' in badFab).toBe(true);
  });
});

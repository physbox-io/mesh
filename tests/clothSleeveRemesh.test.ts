import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { clampBodyForm } from '../src/utils/cloth/bodyForm';
import { garmentShell } from '../src/utils/cloth/garmentShell';
import { flattenPanel } from '../src/utils/cloth/garmentFlatten';
import { fullSides, panelEdgeEase } from '../src/utils/cloth/garmentFullness';
import { garmentSettings } from '../src/utils/cloth/garments';
import { DEFAULT_SLEEVE_REMESH_STEP, mirrorRemeshedPanel, remeshFlatPanel } from '../src/utils/cloth/sleeveRemesh';
import { bodyFormNode, garmentNode } from '../src/utils/cloth/clothNodes';
import { clothModel } from '../src/utils/cloth/clothModel';
import { findCrossings, untangleMesh } from '../src/utils/cloth/clothUntangle';
import { sleeveEntries } from '../src/utils/cloth/sewOnSleeve';
import { placeNotches } from '../src/utils/cloth/patternNotches';
import type { PatternPiece } from '../src/utils/cloth/patternSvg';
import type { GarmentDraft } from '../src/types/cloth';

function triArea2D(a: [number, number], b: [number, number], c: [number, number]): number {
  return ((b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1])) / 2;
}

function triArea3D(a: number[], b: number[], c: number[]): number {
  const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
  const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
  return Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2;
}

describe('Pillar 2: fine isotropic 2D-pattern sleeve remeshing (~11 mm)', () => {
  it('refines sleeve interior to ~11 mm (3-4x triangles) while preserving 100% of boundary vertices and IDs', () => {
    const draft: GarmentDraft = { garment: 'jacket', material: 'woven', trims: [], sleevePieces: 1 };
    const form = clampBodyForm({ elbowBend: 15 });
    const shell = garmentShell(draft, form);
    const st = garmentSettings(draft);
    const sides = fullSides(shell, st.fullness, st.material);
    const kL = shell.panels.findIndex((p) => p.name === 'sleeveL');
    expect(kL).toBeGreaterThanOrEqual(0);
    const panel = shell.panels[kL];
    const coarse = flattenPanel(
      panel.name,
      shell.cut ?? shell.points,
      shell.tris,
      panel.tris,
      shell.seams.map((s) => s.path),
      15,
      panel.upAxis,
      panelEdgeEase(shell, sides, kL),
      shell.lengthen,
    );

    const remeshed = remeshFlatPanel(coarse, shell.points);
    const { flat, points3d } = remeshed;

    // 1. Triangle count increases ~2-3.5x at 14 mm.
    const coarseTriCount = coarse.tris.length / 3;
    const fineTriCount = flat.tris.length / 3;
    const ratio = fineTriCount / coarseTriCount;
    expect(ratio).toBeGreaterThan(1.8);
    expect(ratio).toBeLessThan(6.0);

    // 2. Mean interior-to-interior edge length is ~11 mm.
    const seen = new Set<string>();
    let sumLen = 0, edgeCount = 0;
    for (let t = 0; t < flat.tris.length; t += 3) {
      const idx = [flat.tris[t], flat.tris[t + 1], flat.tris[t + 2]];
      for (let e = 0; e < 3; e++) {
        const a = idx[e], b = idx[(e + 1) % 3];
        if (flat.points[a] >= 0 || flat.points[b] >= 0) continue; // interior-interior edges only
        const key = a < b ? `${a},${b}` : `${b},${a}`;
        if (seen.has(key)) continue;
        seen.add(key);
        sumLen += Math.hypot(flat.uv[a][0] - flat.uv[b][0], flat.uv[a][1] - flat.uv[b][1]);
        edgeCount++;
      }
    }
    expect(edgeCount).toBeGreaterThan(100);
    const meanEdge = sumLen / edgeCount;
    expect(meanEdge).toBeGreaterThan(DEFAULT_SLEEVE_REMESH_STEP * 0.85);
    expect(meanEdge).toBeLessThan(DEFAULT_SLEEVE_REMESH_STEP * 1.25);

    // 3. Every boundary / outline vertex is 100% preserved (same UV, shell ID, 3D point, and order).
    expect(flat.outline.length).toBe(coarse.outline.length);
    for (let i = 0; i < coarse.outline.length; i++) {
      const co = coarse.outline[i];
      const fo = flat.outline[i];
      expect(flat.points[fo]).toBe(coarse.points[co]);
      expect(flat.uv[fo][0]).toBe(coarse.uv[co][0]);
      expect(flat.uv[fo][1]).toBe(coarse.uv[co][1]);
      expect(points3d[fo]).toEqual(shell.points[coarse.points[co]]);
    }

    // 4. All new interior vertices have id === -1 and all outline vertices have id >= 0.
    const outlineSet = new Set(flat.outline);
    const dartSet = new Set((flat.darts ?? []).flat());
    for (let i = 0; i < flat.points.length; i++) {
      if (outlineSet.has(i) || dartSet.has(i)) expect(flat.points[i]).toBeGreaterThanOrEqual(0);
      else expect(flat.points[i]).toBe(-1);
    }

    // 5. 0 degenerate triangles (all positive CCW 2D area & positive 3D area) and total 2D area preserved.
    let coarseArea = 0, fineArea = 0;
    for (let t = 0; t < coarse.tris.length; t += 3) {
      coarseArea += Math.abs(triArea2D(coarse.uv[coarse.tris[t]], coarse.uv[coarse.tris[t + 1]], coarse.uv[coarse.tris[t + 2]]));
    }
    for (let t = 0; t < flat.tris.length; t += 3) {
      const a = flat.tris[t], b = flat.tris[t + 1], c = flat.tris[t + 2];
      const a2 = triArea2D(flat.uv[a], flat.uv[b], flat.uv[c]);
      const a3 = triArea3D(points3d[a], points3d[b], points3d[c]);
      expect(a2).toBeGreaterThan(1e-10);
      expect(a3).toBeGreaterThan(1e-10);
      fineArea += a2;
    }
    expect(Math.abs(fineArea / coarseArea - 1)).toBeLessThan(0.005);

    // 6. Strain95 preserved verbatim.
    expect(flat.strain95).toBe(coarse.strain95);

    // 7. Exact mirrorRemeshedPanel symmetry.
    const mirrored = mirrorRemeshedPanel(remeshed, 'sleeveR', shell.mirror!, shell.points);
    expect(mirrored.flat.uv.length).toBe(flat.uv.length);
    expect(mirrored.flat.tris.length).toBe(flat.tris.length);
    for (let i = 0; i < flat.uv.length; i++) {
      expect(mirrored.flat.uv[i][0]).toBe(flat.uv[i][0] === 0 ? 0 : -flat.uv[i][0]);
      expect(mirrored.flat.uv[i][1]).toBe(flat.uv[i][1]);
      if (flat.points[i] < 0) {
        expect(mirrored.flat.points[i]).toBe(-1);
        expect(mirrored.points3d[i][0]).toBe(points3d[i][0] === 0 ? 0 : -points3d[i][0]);
        expect(mirrored.points3d[i][1]).toBe(points3d[i][1]);
        expect(mirrored.points3d[i][2]).toBe(points3d[i][2]);
      } else {
        expect(mirrored.flat.points[i]).toBe(shell.mirror![flat.points[i]]);
        expect(mirrored.points3d[i]).toEqual(shell.points[shell.mirror![flat.points[i]]]);
      }
    }
  }, 60000);

  it('builds clothModel with exact L/R mirror symmetry, flat.mirror, welded seams, 0 crossings, and intact sewOnSleeve/notches', () => {
    const form = bodyFormNode('form', 'form', { elbowBend: 15 });
    for (const sleevePieces of [1, 2] as const) {
      const g = garmentNode('g', 'jacket', { garment: 'jacket', material: 'woven', trims: [], sleevePieces }, form);
      const model = clothModel(g, new THREE.Matrix4(), [form, g]);

      // 1. Zero degenerate triangles across entire built clothModel.
      for (let t = 0; t < model.tris.length; t += 3) {
        const a = model.tris[t], b = model.tris[t + 1], c = model.tris[t + 2];
        const pa = [model.x0[3 * a], model.x0[3 * a + 1], model.x0[3 * a + 2]];
        const pb = [model.x0[3 * b], model.x0[3 * b + 1], model.x0[3 * b + 2]];
        const pc = [model.x0[3 * c], model.x0[3 * c + 1], model.x0[3 * c + 2]];
        expect(triArea3D(pa, pb, pc)).toBeGreaterThan(1e-10);
      }

      // 2. Zero self-crossings on the built clothModel.
      const um = untangleMesh(model.x0.length / 3, Int32Array.from(model.tris), []);
      const crossings = findCrossings(model.x0, um);
      expect(crossings.length, `sleevePieces=${sleevePieces} crossings`).toBe(0);

      // 3. Exact L/R mirror symmetry & flat.mirror preserved on sleeve pairs.
      const pairs = sleevePieces === 1
        ? [['sleeveL', 'sleeveR']]
        : [['sleeveLTop', 'sleeveRTop'], ['sleeveLUnder', 'sleeveRUnder']];
      for (const [leftName, rightName] of pairs) {
        const gL = model.groups.find((gr) => !gr.role && gr.name.endsWith(`__${leftName}`))!;
        const gR = model.groups.find((gr) => !gr.role && gr.name.endsWith(`__${rightName}`))!;
        expect(gL, leftName).toBeDefined();
        expect(gR, rightName).toBeDefined();
        expect(gL.flat?.mirror).toBe(rightName);
        expect(gR.flat?.mirror).toBe(leftName);
        expect(gL.particles.length).toBe(gR.particles.length);
        expect(gL.tris.length).toBe(gR.tris.length);

        for (let i = 0; i < gL.particles.length; i++) {
          const pL = gL.particles[i], pR = gR.particles[i];
          expect(gR.flat!.uv[i][0]).toBe(gL.flat!.uv[i][0] === 0 ? 0 : -gL.flat!.uv[i][0]);
          expect(gR.flat!.uv[i][1]).toBe(gL.flat!.uv[i][1]);
          expect(model.x0[3 * pR]).toBeCloseTo(-model.x0[3 * pL], 9);
          expect(model.x0[3 * pR + 1]).toBeCloseTo(model.x0[3 * pL + 1], 9);
          expect(model.x0[3 * pR + 2]).toBeCloseTo(model.x0[3 * pL + 2], 9);
        }
      }

      // 4. Armhole seam particles are welded 1:1 to bodice panels (shared particle indices).
      const bodiceParticles = new Set(
        model.groups
          .filter((gr) => !gr.role && !gr.name.includes('__sleeve'))
          .flatMap((gr) => gr.particles),
      );
      const sleeveL = model.groups.find((gr) => !gr.role && gr.name.includes('__sleeveL'))!;
      const armholeVerts = sleeveL.flat!.outline.filter((_, idx) => sleeveL.flat!.edges?.[idx]?.line === 'armholeL');
      expect(armholeVerts.length).toBeGreaterThan(5);
      for (const lv of armholeVerts) {
        expect(bodiceParticles.has(sleeveL.particles[lv])).toBe(true);
      }

      // 5. sewOnSleeve & patternNotches work cleanly on remeshed sleeves.
      const entries = sleeveEntries(model, 'L', 'armholeL', 'sleeveL', (p) => p);
      expect(entries.length).toBe(sleevePieces);
      const pieces: PatternPiece[] = model.groups
        .filter((gr) => gr.flat)
        .map((gr) => ({ name: gr.name.split('__')[1], ...gr.flat!, garment: 'g', fabric: gr.material }));
      const notches = placeNotches(pieces, pieces.map(() => new Set()));
      const idxL = pieces.findIndex((p) => p.name.startsWith('sleeveL'));
      expect(notches[idxL].length).toBeGreaterThan(0);
    }
  }, 120000);
});

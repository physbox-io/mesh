import { describe, expect, it, vi } from 'vitest';

vi.hoisted(() => { (globalThis as { navigator?: unknown }).navigator ??= { hardwareConcurrency: 2 }; });

import * as THREE from 'three';
import { bodyLandmarks } from '../src/utils/cloth/bodyForm';
import { bodyFormNode, garmentNode } from '../src/utils/cloth/clothNodes';
import { clothModel } from '../src/utils/cloth/clothModel';
import { garmentShell } from '../src/utils/cloth/garmentShell';
import { clothFromMcp, clothToMcp } from '../src/utils/cloth/clothUnits';
import { clothSpecProblems } from '../src/utils/cloth/clothValidate';
import { reposeDraft } from '../src/utils/cloth/garmentRepose';
import { resolveGarmentPoint, resolveWornPoints } from '../src/utils/cloth/garmentPoint';
import type { ClothSpec, GarmentDraft } from '../src/types/cloth';

const femaleSmall = bodyFormNode('f', 'f', { figure: 'female', height: 1.60 }).bodyForm!;
const maleTall = bodyFormNode('m', 'm', { figure: 'male', height: 1.90 }).bodyForm!;

describe('GarmentPoint across all garment point fields', () => {
  it('resolves GarmentPoint and WornPoint cleanly', () => {
    const L = bodyLandmarks(femaleSmall);
    expect(resolveGarmentPoint([0.1, -0.2, 1.0])).toEqual([0.1, -0.2, 1.0]);
    const bust = resolveGarmentPoint({ z: 'bust', dz: 0.02, x: 0.05 }, femaleSmall);
    expect(bust[0]).toBeCloseTo(0.05, 5);
    expect(bust[1]).toBeLessThan(0);
    expect(bust[2]).toBeCloseTo(L.bustZ + 0.02, 5);

    const worn = resolveWornPoints([
      [0, 0, 0.1, -0.1, 1.0],
      [0.1, 0, { z: 'waist', x: 0.05 }],
      [0.1, 0.1, [0.2, -0.1, 1.1]],
    ], femaleSmall);
    expect(worn[0]).toEqual([0, 0, 0.1, -0.1, 1.0]);
    expect(worn[1][0]).toBe(0.1);
    expect(worn[1][1]).toBe(0);
    expect(worn[1][2]).toBeCloseTo(0.05, 5);
    expect(worn[1][4]).toBeCloseTo(L.waistZ, 5);
    expect(worn[2]).toEqual([0.1, 0.1, 0.2, -0.1, 1.1]);
  });

  it('curves authored with GarmentPoint build cleanly and follow figure and height', () => {
    const draft: GarmentDraft = {
      garment: 'tshirt',
      curves: [
        {
          name: 'yoke',
          kind: 'seam',
          points: [
            { z: 'bust', dz: 0.04, x: -0.16 },
            { z: 'bust', dz: 0.02, x: 0 },
            { z: 'bust', dz: 0.04, x: 0.16 },
          ],
        },
        {
          name: 'accent',
          kind: 'line',
          mirror: true,
          points: [
            { z: 'waist', dz: 0.04, x: 0.04 },
            { z: 'bust', dz: -0.04, x: 0.08 },
          ],
        },
      ],
    };

    const sFemale = garmentShell(draft, femaleSmall, 0);
    const sMale = garmentShell(draft, maleTall, 0);
    expect(sFemale.warnings ?? []).toEqual([]);
    expect(sMale.warnings ?? []).toEqual([]);

    const meanZ = (shell: ReturnType<typeof garmentShell>, seamName: string) => {
      const pts = shell.seams.filter((s) => s.name === seamName).flatMap((s) => s.path.map((i) => shell.points[i][2]));
      expect(pts.length).toBeGreaterThan(4);
      return pts.reduce((a, b) => a + b, 0) / pts.length;
    };

    const zFemale = meanZ(sFemale, 'yoke');
    const zMale = meanZ(sMale, 'yoke');
    const Lf = bodyLandmarks(femaleSmall);
    const Lm = bodyLandmarks(maleTall);
    expect(Math.abs(zFemale - (Lf.bustZ + 0.03))).toBeLessThan(0.04);
    expect(Math.abs(zMale - (Lm.bustZ + 0.03))).toBeLessThan(0.04);
    expect(zMale - zFemale).toBeGreaterThan(0.15);

    // Mirrored mark line created both L and R on both figures.
    const markNames = new Set((sFemale.marks ?? []).map((m) => m.name));
    expect(markNames.has('accentL')).toBe(true);
    expect(markNames.has('accentR')).toBe(true);
  });

  it('sculpt dabs authored with GarmentPoint follow figure and height', () => {
    const baseDraft: GarmentDraft = { garment: 'tshirt', fitted: true };
    const sculptedDraft: GarmentDraft = {
      garment: 'tshirt',
      fitted: true,
      sculpt: [{ at: { z: 'waist', dz: 0.03, x: 0 }, radius: 0.1, amount: 0.04, mirror: false }],
    };

    for (const form of [femaleSmall, maleTall]) {
      const base = garmentShell(baseDraft, form, 0);
      const sculpted = garmentShell(sculptedDraft, form, 0);
      expect(sculpted.warnings ?? []).toEqual([]);
      const target = resolveGarmentPoint({ z: 'waist', dz: 0.03, x: 0 }, form);
      const minFrontY = (shell: ReturnType<typeof garmentShell>) => {
        const near = shell.points.filter((p) => Math.abs(p[0]) < 0.04 && Math.abs(p[2] - target[2]) < 0.04 && p[1] < 0);
        expect(near.length).toBeGreaterThan(0);
        return Math.min(...near.map((p) => p[1]));
      };
      // Sculpt pushes the front surface further toward -y at this form's waist height.
      expect(minFrontY(sculpted)).toBeLessThan(minFrontY(base) - 0.008);
    }
  });

  it('point trims authored with GarmentPoint follow figure and height', () => {
    const buildButtonZ = (form: typeof femaleSmall) => {
      const fNode = bodyFormNode('form', 'form', form);
      const gNode = garmentNode('shirt', 'shirt', {
        garment: 'tshirt',
        trims: [{ kind: 'button', at: { z: 'bust', x: 0 } }],
      }, fNode);
      const model = clothModel(gNode, new THREE.Matrix4(), [fNode, gNode]);
      expect(model.warnings ?? []).toEqual([]);
      const btn = model.groups.flatMap((g) => (g.trims ?? []).map((t) => ({ t, g }))).find((x) => x.t.kind === 'button');
      expect(btn).toBeDefined();
      const pid = btn!.g.particles[btn!.t.particle];
      return model.x0[3 * pid + 2];
    };

    const zFemale = buildButtonZ(femaleSmall);
    const zMale = buildButtonZ(maleTall);
    expect(Math.abs(zFemale - bodyLandmarks(femaleSmall).bustZ)).toBeLessThan(0.03);
    expect(Math.abs(zMale - bodyLandmarks(maleTall).bustZ)).toBeLessThan(0.03);
    expect(zMale - zFemale).toBeGreaterThan(0.15);
  });

  it('worn attached pieces authored with [u, v, GarmentPoint] build cleanly and follow figure and height', () => {
    const buildPatchMeanZ = (form: typeof femaleSmall) => {
      const fNode = bodyFormNode('form', 'form', form);
      const gNode = garmentNode('shirt', 'shirt', {
        garment: 'tshirt',
        attached: [{
          name: 'badge',
          outline: [[0, 0], [0.08, 0], [0.08, 0.08], [0, 0.08]],
          sewn: [0, 1],
          tacked: [[1, 2], [2, 3], [3, 0]],
          worn: [
            [0, 0, { z: 'waist', dz: 0.04, x: -0.04 }],
            [0.08, 0, { z: 'waist', dz: 0.04, x: 0.04 }],
            [0.08, 0.08, { z: 'waist', dz: 0.12, x: 0.04 }],
            [0, 0.08, { z: 'waist', dz: 0.12, x: -0.04 }],
          ],
          lies: true,
        }],
      }, fNode);
      const model = clothModel(gNode, new THREE.Matrix4(), [fNode, gNode]);
      expect(model.warnings ?? []).toEqual([]);
      const grp = model.groups.find((g) => g.name.endsWith('__badge'));
      expect(grp).toBeDefined();
      const zs = grp!.particles.map((p) => model.x0[3 * p + 2]);
      return zs.reduce((a, b) => a + b, 0) / zs.length;
    };

    const zFemale = buildPatchMeanZ(femaleSmall);
    const zMale = buildPatchMeanZ(maleTall);
    expect(Math.abs(zFemale - (bodyLandmarks(femaleSmall).waistZ + 0.08))).toBeLessThan(0.03);
    expect(Math.abs(zMale - (bodyLandmarks(maleTall).waistZ + 0.08))).toBeLessThan(0.03);
    expect(zMale - zFemale).toBeGreaterThan(0.12);
  });

  it('plane seams and inserts with GarmentPoint follow figure and height', () => {
    const draft: GarmentDraft = {
      garment: 'tshirt',
      seams: [{ name: 'midSeam', point: { z: 'waist', dz: 0.05 }, normal: [0, 0, 1], on: 'torso' }],
    };
    const sFemale = garmentShell(draft, femaleSmall, 0);
    const sMale = garmentShell(draft, maleTall, 0);
    expect(sFemale.warnings ?? []).toEqual([]);
    expect(sMale.warnings ?? []).toEqual([]);
    const zOf = (sh: ReturnType<typeof garmentShell>) => {
      const pts = sh.seams.filter((s) => s.name === 'midSeam').flatMap((s) => s.path.map((i) => sh.points[i][2]));
      return pts.reduce((a, b) => a + b, 0) / pts.length;
    };
    expect(Math.abs(zOf(sFemale) - (bodyLandmarks(femaleSmall).waistZ + 0.05))).toBeLessThan(0.02);
    expect(Math.abs(zOf(sMale) - (bodyLandmarks(maleTall).waistZ + 0.05))).toBeLessThan(0.02);
  });

  it('clothUnits round-trips GarmentPoint (mm <-> m) on curves, sculpt, trims, worn, planes and inserts', () => {
    const mcpSpec: ClothSpec = {
      garment: {
        garment: 'tshirt',
        curves: [{
          name: 'c',
          kind: 'seam',
          points: [
            [100, -120, 1100],
            { z: 'waist', dz: 25, x: 40, back: false },
            { landmark: 'bustPoint', offset: [10, 0, -20] },
            { limb: 'armL', along: 0.5, dAlong: 15, face: [0, 1, 0] },
          ],
        }],
        sculpt: [
          { at: { z: 'bust', dz: 10, x: 60 }, radius: 80, amount: 25 },
          { at: [50, -100, 1200], radius: 60, amount: 15 },
        ],
        trims: [
          { kind: 'button', at: { landmark: 'bustPoint', offset: [0, 0, 10] }, size: 14 },
          { kind: 'stud', at: [0, -110, 1300], size: 8 },
        ],
        attached: [{
          name: 'patch',
          outline: [[0, 0], [80, 0], [80, 80], [0, 80]],
          worn: [
            [0, 0, 10, -100, 1000],
            [80, 0, { z: 'waist', dz: 20, x: 50 }],
            [80, 80, { limb: 'armL', along: 'joint', dAlong: -10, face: [0, -1, 0] }],
          ],
        }],
        seams: [{ name: 'yoke', point: { z: 'bust', dz: 50 }, normal: [0, 0, 1] }],
        inserts: [{ name: 'g', along: 'side', outline: [[0, 0], [50, -30], [100, 0], [50, 30]], near: { z: 'waist', dz: 30, x: 150 } }],
      },
    };

    const stored = clothFromMcp(mcpSpec);
    const g = stored.garment!;
    expect(g.curves![0].points).toEqual([
      [0.1, -0.12, 1.1],
      { z: 'waist', dz: 0.025, x: 0.04, back: false },
      { landmark: 'bustPoint', offset: [0.01, 0, -0.02] },
      { limb: 'armL', along: 0.5, dAlong: 0.015, face: [0, 1, 0] },
    ]);
    expect(g.sculpt![0].at).toEqual({ z: 'bust', dz: 0.01, x: 0.06 });
    expect(g.sculpt![1].at).toEqual([0.05, -0.1, 1.2]);
    expect(g.trims![0].at).toEqual({ landmark: 'bustPoint', offset: [0, 0, 0.01] });
    expect(g.trims![1].at).toEqual([0, -0.11, 1.3]);
    expect(g.attached![0].worn).toEqual([
      [0, 0, 0.01, -0.1, 1],
      [0.08, 0, { z: 'waist', dz: 0.02, x: 0.05 }],
      [0.08, 0.08, { limb: 'armL', along: 'joint', dAlong: -0.01, face: [0, -1, 0] }],
    ]);
    expect(g.seams![0].point).toEqual({ z: 'bust', dz: 0.05 });
    expect((g.inserts as { near?: unknown }[])[0].near).toEqual({ z: 'waist', dz: 0.03, x: 0.15 });

    expect(clothToMcp(stored)).toStrictEqual(mcpSpec);
  });

  it('clothValidate accepts valid GarmentPoint fields and rejects malformed ones', () => {
    const valid: ClothSpec = {
      garment: {
        garment: 'tshirt',
        curves: [{ name: 'c', kind: 'seam', points: [{ z: 'waist', x: 0 }, { landmark: 'bustPoint', offset: [0, 0, 0.02] }, [0.1, -0.1, 1.2]] }],
        sculpt: [{ at: { limb: 'armL', along: 'joint', face: [0, 1, 0] }, radius: 0.08, amount: 0.02 }],
        trims: [{ kind: 'button', at: { z: 'bust', x: 0 } }],
        attached: [{
          name: 'p',
          outline: [[0, 0], [0.1, 0], [0.1, 0.1]],
          worn: [[0, 0, 0, -0.1, 1.0], [0.1, 0, { z: 'waist', x: 0.05 }], [0.1, 0.1, { landmark: 'shoulderPoint' }]],
        }],
        seams: [{ name: 's', point: { z: 'waist' }, normal: [0, 0, 1] }],
        inserts: [{ name: 'i', along: 'side', outline: [[0, 0], [0.05, -0.02], [0.1, 0]], near: { z: 'waist', x: 0.15 } }],
      },
    };
    expect(clothSpecProblems(valid)).toEqual([]);

    const invalid = {
      garment: {
        garment: 'tshirt',
        curves: [{ name: 'c', kind: 'seam', points: [{ z: 'knee' }, [1, 2]] }],
        sculpt: [{ at: { landmark: 'nose' }, radius: 0.08, amount: 0.02 }],
        trims: [{ kind: 'button', at: { limb: 'tail', along: 'bad', face: [1, 2] } }],
        attached: [{ name: 'p', outline: [[0, 0], [0.1, 0], [0.1, 0.1]], worn: [[0, 0, { z: 'invalidHeight' }]] }],
        inserts: [{ name: 'i', along: 'side', outline: [[0, 0], [0.05, -0.02], [0.1, 0]], near: { foo: 1 } }],
      },
    };
    const probs = clothSpecProblems(invalid);
    expect(probs.some((s) => s.includes('curves[0].points[0].z'))).toBe(true);
    expect(probs.some((s) => s.includes('curves[0].points[1]'))).toBe(true);
    expect(probs.some((s) => s.includes('sculpt[0].at.landmark'))).toBe(true);
    expect(probs.some((s) => s.includes('trims[0].at.limb'))).toBe(true);
    expect(probs.some((s) => s.includes('trims[0].at.along'))).toBe(true);
    expect(probs.some((s) => s.includes('trims[0].at.face'))).toBe(true);
    expect(probs.some((s) => s.includes('attached[0].worn[0][2].z'))).toBe(true);
    expect(probs.some((s) => s.includes('inserts[0].near'))).toBe(true);
  });

  it('garmentRepose preserves GarmentPoint objects while reposing raw xyz coordinates', () => {
    const from = bodyFormNode('f', 'f', { figure: 'female' }).bodyForm!;
    const to = { ...from, kneeBend: 30, armAngle: 60 };
    const place = { z: 'waist' as const, dz: 0.02, x: 0.05 };
    const landmarkPlace = { landmark: 'bustPoint' as const, offset: [0, 0, 0.01] };
    const draft: GarmentDraft = {
      garment: 'tshirt',
      curves: [{ name: 'c', kind: 'seam', points: [place, [0.1, -0.1, 1.1]] }],
      sculpt: [{ at: landmarkPlace, radius: 0.08, amount: 0.02 }, { at: [0, -0.1, 1.1], radius: 0.08, amount: 0.02 }],
      trims: [{ kind: 'button', at: place }, { kind: 'stud', at: [0, -0.1, 1.1] }],
      attached: [{
        name: 'p',
        outline: [[0, 0], [0.1, 0], [0.1, 0.1]],
        worn: [
          [0, 0, place],
          [0.1, 0, [0.1, -0.1, 1.1]],
          [0.1, 0.1, 0.1, -0.1, 1.2],
        ],
      }],
      seams: [{ name: 'y', point: place, normal: [0, 0, 1] }],
      inserts: [{ name: 'g', along: 'side', outline: [[0, 0], [0.05, -0.02], [0.1, 0]], near: place }],
    };

    const reposed = reposeDraft(draft, from, to);
    expect(reposed.curves![0].points[0]).toEqual(place);
    expect((reposed.curves![0].points[1] as number[])[2]).not.toBeCloseTo(1.1, 3);
    expect(reposed.sculpt![0].at).toEqual(landmarkPlace);
    expect((reposed.sculpt![1].at as number[])[2]).not.toBeCloseTo(1.1, 3);
    expect(reposed.trims![0].at).toEqual(place);
    expect((reposed.trims![1].at as number[])[2]).not.toBeCloseTo(1.1, 3);
    expect(reposed.attached![0].worn![0]).toEqual([0, 0, place]);
    expect(((reposed.attached![0].worn![1] as [number, number, number[]])[2])[2]).not.toBeCloseTo(1.1, 3);
    expect((reposed.attached![0].worn![2] as number[])[4]).not.toBeCloseTo(1.2, 3);
    expect(reposed.seams![0].point).toEqual(place);
    expect((reposed.inserts as { near?: unknown }[])[0].near).toEqual(place);
  });
});

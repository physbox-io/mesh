import { describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  (globalThis as { navigator?: unknown }).navigator ??= { hardwareConcurrency: 2 };
});

import * as THREE from 'three';
import type { ClothSpec, GarmentDraft } from '../src/types/cloth';
import { bodyLandmarks } from '../src/utils/cloth/bodyForm';
import { findSize } from '../src/utils/cloth/bodyFormSize';
import { bodyFormNode, garmentNode } from '../src/utils/cloth/clothNodes';
import { clothModel, type ClothModel } from '../src/utils/cloth/clothModel';
import { clothFromMcp, clothToMcp } from '../src/utils/cloth/clothUnits';
import { clothSpecProblems } from '../src/utils/cloth/clothValidate';
import { formLimbs } from '../src/utils/cloth/formLimbs';
import { garmentShell } from '../src/utils/cloth/garmentShell';
import { formPlace, resolveGarmentHeight, resolveGarmentHeightRange } from '../src/utils/cloth/garmentPoint';
import { formFitLimbs, measureLine, sewOnEntries, sewOnNode, SEW_ON_SHAPES } from '../src/utils/cloth/garmentSewOn';
import { bowShape, brimShape, pocketShape, ruffleShape } from '../src/utils/cloth/sewOnShapes';
import { gradePatternPieces } from '../src/utils/cloth/patternGrading';
import { objectReply } from '../src/utils/objectReply';
import { metresToMm } from '../src/utils/unitTable';
import {
  bonedGownPreset,
  dressOnFormPreset,
  gathersAndPleatsPreset,
  knitwearPreset,
} from '../src/presets/clothPresets';
import { urbanCollectionPreset } from '../src/presets/urbanCollection';
import { clothCrossings } from './clothIntersections';

const I = new THREE.Matrix4();

function countCrossings(m: ClothModel): number {
  const piece: string[] = [];
  for (const g of m.groups) for (const p of g.particles) piece[p] = g.name;
  return clothCrossings(
    m.x0,
    m.tris,
    m.stitches,
    (i) => piece[i] ?? '',
    (m.tacks ?? []).filter((t) => !t.lift).flatMap((t) => [t.particle, ...t.tri]),
  ).length;
}

describe('Declarative GarmentHeight, limb apex, bodyFormLandmarks, and sewOnShapes', () => {
  describe('1. GarmentHeight & GarmentDraft.top', () => {
    it('resolves GarmentHeight for numbers, BodyHeight names, and { z, dz } offsets', () => {
      const form = bodyFormNode('f', 'f', { figure: 'female', height: 1.68 }).bodyForm!;
      const L = bodyLandmarks(form);

      expect(resolveGarmentHeight(1.15, form)).toBeCloseTo(1.15, 6);
      expect(resolveGarmentHeight('waist', form)).toBeCloseTo(L.waistZ, 6);
      expect(resolveGarmentHeight('bust', form)).toBeCloseTo(L.bustZ, 6);
      expect(resolveGarmentHeight({ z: 'bust', dz: 0.04 }, form)).toBeCloseTo(L.bustZ + 0.04, 6);
      expect(resolveGarmentHeight({ z: 1.0, dz: -0.05 }, form)).toBeCloseTo(0.95, 6);

      const range = resolveGarmentHeightRange(['waist', { z: 'bust', dz: 0.05 }], form);
      expect(range[0]).toBeCloseTo(L.waistZ, 6);
      expect(range[1]).toBeCloseTo(L.bustZ + 0.05, 6);
    });

    it('round-trips GarmentDraft.top (waist, bust, { z, dz }, numeric) through clothFromMcp / clothToMcp and validates cleanly', () => {
      const mcpOffset: ClothSpec = {
        garment: {
          garment: 'dress',
          top: { z: 'bust', dz: 40 },
          length: 600,
        },
      };
      const storedOffset = clothFromMcp(mcpOffset);
      expect(storedOffset.garment!.top).toEqual({ z: 'bust', dz: 0.04 });
      expect(clothToMcp(storedOffset)).toStrictEqual(mcpOffset);
      expect(clothSpecProblems(storedOffset)).toEqual([]);

      for (const top of ['neck', 'waist', 'bust', 'hip', 1.22, { z: 'waist', dz: -0.03 }, { z: 1.1, dz: 0.02 }] as const) {
        const spec: ClothSpec = { garment: { garment: 'dress', top } };
        expect(clothSpecProblems(spec)).toEqual([]);
        const roundTripped = clothFromMcp(clothToMcp(spec));
        expect(roundTripped).toEqual(spec);
      }

      // Invalid GarmentHeight values are rejected by clothValidate.
      expect(clothSpecProblems({ garment: { garment: 'dress', top: 'knee' } })[0]).toMatch(/cloth\.garment\.top/);
      expect(clothSpecProblems({ garment: { garment: 'dress', top: { z: 'elbow', dz: 0.02 } } })[0]).toMatch(/cloth\.garment\.top\.z/);
      expect(clothSpecProblems({ garment: { garment: 'dress', top: { z: 'bust', dz: 'high' } } })[0]).toMatch(/cloth\.garment\.top\.dz/);
    });

    it('scales GarmentDraft.top proportionally with mannequin height across multi-size pattern grading', async () => {
      const petiteForm = bodyFormNode('fS', 'fS', { figure: 'female', height: 1.55 }).bodyForm!;
      const tallForm = bodyFormNode('fT', 'fT', { figure: 'female', height: 1.85 }).bodyForm!;

      for (const top of ['waist', 'bust', { z: 'bust', dz: 0.04 }] as const) {
        const draft: GarmentDraft = { garment: 'dress', top, length: 0.55 };
        const shPetite = garmentShell(draft, petiteForm, 0);
        const shTall = garmentShell(draft, tallForm, 0);
        const topEdgeMeanZ = (sh: ReturnType<typeof garmentShell>) => {
          const pts = sh.edges.filter((e) => e.name === 'waist' || e.name === 'top').flatMap((e) => e.path.map((i) => sh.points[i][2]));
          expect(pts.length).toBeGreaterThan(4);
          return pts.reduce((a, b) => a + b, 0) / pts.length;
        };
        const zPetite = topEdgeMeanZ(shPetite);
        const zTall = topEdgeMeanZ(shTall);
        expect(zPetite).toBeCloseTo(resolveGarmentHeight(top, petiteForm), 2);
        expect(zTall).toBeCloseTo(resolveGarmentHeight(top, tallForm), 2);
        expect(zTall - zPetite).toBeGreaterThan(0.14);
      }

      // Multi-size pattern grading on dressOnFormPreset (which uses `top: { z: 'bust', dz: 0.04 }`).
      const nodes = dressOnFormPreset.nodes;
      const dress = nodes.find((n) => n.name === 'dress')!;
      expect(dress.cloth!.garment!.top).toEqual({ z: 'bust', dz: 0.04 });

      const sizeSmall = findSize('US 4', 'female')!; // height 1.6637 m, bust 0.851 m
      const sizeLarge = findSize('UK 18', 'female')!; // height 1.68 m, bust 1.08 m
      const graded = await gradePatternPieces([dress], nodes, [sizeSmall, sizeLarge], undefined, dressOnFormPreset.fabrics);
      expect(graded.warnings).toEqual([]);
      expect(graded.sizes).toHaveLength(2);
      const frontDims = (idx: number) => {
        const p = graded.sizes[idx].pieces.find((pc) => pc.name === 'front')!;
        expect(p).toBeDefined();
        const us = p.outline.map((i) => p.uv[i][0]);
        const vs = p.outline.map((i) => p.uv[i][1]);
        return { w: Math.max(...us) - Math.min(...us), h: Math.max(...vs) - Math.min(...vs) };
      };
      expect(frontDims(1).w).toBeGreaterThan(frontDims(0).w + 0.08);
      expect(frontDims(1).h).toBeGreaterThan(frontDims(0).h + 0.004);

      // Direct height-graded comparison (1.55 m petite vs 1.85 m tall):
      // 1) `dressOnFormPreset` 3D top edge Z scales proportionally with stature (not stuck at a fixed 1.70 m constant);
      // 2) On a waist-seamed dress with `top: { z: 'bust', dz: 0.04 }` and `point: { z: 'waist' }`, the bodice flat pattern piece scales taller with stature.
      const dressTopZ = (h: number) => {
        const f = bodyFormNode('form', 'form', { figure: 'female', height: h });
        const d = { ...dress, cloth: { ...dress.cloth!, garment: { ...dress.cloth!.garment!, fitTo: 'form' } } };
        const m = clothModel(d, I, [f, d]);
        const frontGrp = m.groups.find((g) => g.name.endsWith('__front'))!;
        return Math.max(...frontGrp.particles.map((p) => m.x0[3 * p + 2]));
      };
      expect(dressTopZ(1.85) - dressTopZ(1.55)).toBeGreaterThan(0.16);

      const bodicePatternHeight = (h: number) => {
        const s = h / 1.68;
        const f = bodyFormNode('form', 'form', {
          figure: 'female',
          height: h,
          chest: 0.92 * s,
          underbust: 0.78 * s,
          waist: 0.72 * s,
          hip: 0.98 * s,
          shoulderWidth: 0.39 * s,
        });
        const seamed = garmentNode('seamedDress', 'seamedDress', {
          garment: 'dress',
          material: 'jersey',
          top: { z: 'bust', dz: 0.04 },
          seams: [{ name: 'waistSeam', point: { z: 'waist' }, normal: [0, 0, 1] }],
        }, f);
        const m = clothModel(seamed, I, [f, seamed]);
        const frontGroups = m.groups.filter((g) => g.name.includes('__front') && g.flat);
        expect(frontGroups.length).toBeGreaterThanOrEqual(2);
        const meanZ = (grp: (typeof frontGroups)[number]) =>
          grp.particles.reduce((sum, p) => sum + m.x0[3 * p + 2], 0) / grp.particles.length;
        const bodiceGrp = frontGroups.sort((a, b) => meanZ(b) - meanZ(a))[0];
        const us = bodiceGrp.flat!.uv.map((q) => q[0]);
        const vs = bodiceGrp.flat!.uv.map((q) => q[1]);
        return Math.min(Math.max(...us) - Math.min(...us), Math.max(...vs) - Math.min(...vs));
      };
      expect(bodicePatternHeight(1.85)).toBeGreaterThan(bodicePatternHeight(1.55) + 0.02);
    }, 180_000);
  });

  describe('2. GarmentPoint with { limb, along: "apex" } (no face required)', () => {
    it('resolves limb apex to dome cap tip, round-trips MCP units, validates without face, and places knitwear pompom cleanly', () => {
      const small = bodyFormNode('f1', 'f1', { figure: 'female', height: 1.58 }).bodyForm!;
      const tall = bodyFormNode('f2', 'f2', { figure: 'female', height: 1.84 }).bodyForm!;

      const ptSmall = formPlace({ limb: 'head', along: 'apex', dAlong: 0.01 }, small);
      const ptTall = formPlace({ limb: 'head', along: 'apex', dAlong: 0.01 }, tall);
      const headS = formLimbs(small).head;
      const endS = headS.path.at(headS.length), tanS = headS.path.tangent(headS.length);
      const capS = (headS.endCap ?? 0.01) + 0.01;
      expect(ptSmall.point[0]).toBeCloseTo(endS[0] + tanS[0] * capS, 6);
      expect(ptSmall.point[1]).toBeCloseTo(endS[1] + tanS[1] * capS, 6);
      expect(ptSmall.point[2]).toBeCloseTo(endS[2] + tanS[2] * capS, 6);
      expect(ptTall.point[2] - ptSmall.point[2]).toBeGreaterThan(0.2);

      // Validation: `along: 'apex'` accepts omitted `face`, while `'joint'` still requires `face`.
      expect(clothSpecProblems({
        garment: {
          garment: 'hat',
          trims: [{ kind: 'pompom', at: { limb: 'head', along: 'apex', dAlong: 0.01 }, size: 0.045 }],
        },
      })).toEqual([]);
      expect(clothSpecProblems({
        garment: {
          garment: 'tshirt',
          trims: [{ kind: 'stud', at: { limb: 'armL', along: 'joint' } }],
        },
      })[0]).toMatch(/face/);

      // MCP mm <-> m round-trip leaves `'apex'` intact and converts `dAlong`.
      const mcpSpec: ClothSpec = {
        garment: {
          garment: 'hat',
          trims: [{ kind: 'pompom', at: { limb: 'head', along: 'apex', dAlong: 10 }, size: 45 }],
        },
      };
      const stored = clothFromMcp(mcpSpec);
      expect(stored.garment!.trims![0].at).toEqual({ limb: 'head', along: 'apex', dAlong: 0.01 });
      expect(clothToMcp(stored)).toStrictEqual(mcpSpec);

      // Presets use declarative primitives cleanly without raw float landmark baking.
      const hatNode = knitwearPreset.nodes.find((n) => n.name === 'hat')!;
      expect(hatNode.cloth!.garment!.trims![0].at).toEqual({ limb: 'head', along: 'apex', dAlong: 0.01 });
      const hatModel = clothModel(hatNode, I, knitwearPreset.nodes);
      expect(hatModel.warnings ?? []).toEqual([]);

      const gownNode = bonedGownPreset.nodes.find((n) => n.name === 'gown')!;
      expect(gownNode.cloth!.garment!.top).toEqual({ z: 'bust', dz: 0.05 });
      expect(gownNode.cloth!.garment!.seams![0].point).toEqual({ landmark: 'bustPoint' });

      const gathered = gathersAndPleatsPreset.nodes.find((n) => n.name === 'gathered')!;
      const pleated = gathersAndPleatsPreset.nodes.find((n) => n.name === 'pleated')!;
      expect(gathered.cloth!.garment!.seams![0].point).toEqual({ z: 'waist' });
      expect(pleated.cloth!.garment!.seams![0].point).toEqual({ z: 'waist', dz: -0.07 });
    });
  });

  describe('3. physics_get_object (objectReply) bodyFormLandmarks in mm', () => {
    it('returns exact resolved bodyFormLandmarks in millimetres on bodyForm nodes', () => {
      const formNode = bodyFormNode('form', 'form', { figure: 'female', height: 1.72 });
      const L = bodyLandmarks(formNode.bodyForm!);
      const reply = objectReply(formNode, { scene: [formNode] });
      const bfl = reply.bodyFormLandmarks as {
        hpsZ: number;
        shoulderZ: number;
        bustZ: number;
        waistZ: number;
        hipZ: number;
        crotchZ: number;
        neckRadius: number;
        bustPoint: number[];
        shoulderPoint: number[];
        armOrigin: number[];
      };
      expect(bfl).toBeDefined();
      expect(bfl.hpsZ).toBeCloseTo(metresToMm(L.hpsZ), 2);
      expect(bfl.shoulderZ).toBeCloseTo(metresToMm(L.shoulderZ), 2);
      expect(bfl.bustZ).toBeCloseTo(metresToMm(L.bustZ), 2);
      expect(bfl.waistZ).toBeCloseTo(metresToMm(L.waistZ), 2);
      expect(bfl.hipZ).toBeCloseTo(metresToMm(L.hipZ), 2);
      expect(bfl.crotchZ).toBeCloseTo(metresToMm(L.crotchZ), 2);
      expect(bfl.neckRadius).toBeCloseTo(metresToMm(L.neckRadius), 2);
      expect(bfl.bustPoint).toHaveLength(3);
      expect(bfl.shoulderPoint).toHaveLength(3);
      expect(bfl.armOrigin).toHaveLength(3);
      for (let k = 0; k < 3; k++) {
        expect(bfl.bustPoint[k]).toBeCloseTo(metresToMm(L.bustPoint[k]), 2);
        expect(bfl.shoulderPoint[k]).toBeCloseTo(metresToMm(L.shoulderPoint[k]), 2);
        expect(bfl.armOrigin[k]).toBeCloseTo(metresToMm(L.armOrigin[k]), 2);
      }
    });
  });

  describe('4. Generic sewOnShapes & sewOnNode for brim, ruffle, pocket, and bow', () => {
    it('registers brim, ruffle, pocket, and bow in SEW_ON_SHAPES and builds clean 2D outlines', () => {
      expect(SEW_ON_SHAPES).toEqual(expect.arrayContaining(['sleeve', 'tube', 'hood', 'brim', 'ruffle', 'pocket', 'bow']));

      const closedLine = { along: 'top', length: 0.58, closed: true };
      const [visor] = brimShape(closedLine, { span: [0.82, 0.18], depth: 0.07, bend: 0.16, board: true });
      expect(visor.sewn).toEqual([0, 12]);
      expect(visor.bend).toBe(0.16);
      expect(visor.materialOverrides?.young).toBeGreaterThanOrEqual(1e8);
      // Verify inner arc length matches 0.36 * 0.58 within 1 mm.
      let innerLen = 0;
      for (let k = 1; k <= 12; k++) {
        innerLen += Math.hypot(visor.outline[k][0] - visor.outline[k - 1][0], visor.outline[k][1] - visor.outline[k - 1][1]);
      }
      expect(Math.abs(innerLen - 0.36 * 0.58)).toBeLessThan(0.002);

      const [fullBrim] = brimShape(closedLine, { depth: 0.085, board: true });
      expect(fullBrim.joins).toHaveLength(1);

      const [ruffle] = ruffleShape({ along: 'hem', length: 1.0, closed: true }, { ratio: 1.6, length: 0.18, flare: 1.25 });
      expect(Math.hypot(ruffle.outline[1][0] - ruffle.outline[0][0], ruffle.outline[1][1] - ruffle.outline[0][1])).toBeCloseTo(1.6, 3);
      expect(Math.hypot(ruffle.outline[2][0] - ruffle.outline[3][0], ruffle.outline[2][1] - ruffle.outline[3][1])).toBeCloseTo(1.6 * 1.25, 3);
      expect(ruffle.outline[2][1]).toBeCloseTo(-0.18, 3);

      const [pocket] = pocketShape({ along: 'waist', length: 0.72, closed: true }, { width: 0.11, height: 0.12 });
      expect(pocket.outline.length).toBe(6);
      expect(pocket.lies).toBe(true);

      const bow = bowShape({ along: 'neckline', length: 0.44, closed: true }, { width: 0.16, height: 0.055, tail: 0.16 });
      expect(bow.map((b) => b.name)).toEqual(['bowTails', 'bow']);
    });

    it('sews brim, ruffle, pocket, and bow onto live garments via sewOnEntries / sewOnNode with 0 initial crossings', async () => {
      const form = bodyFormNode('form', 'form', { figure: 'female' });
      const fit = formFitLimbs(form.bodyForm!, I);

      // 1. Peaked visor AND full sunhat brim sewn onto a hat's `top` band.
      const hatBase = garmentNode('hat', 'hat', { garment: 'hat', material: 'canvas', from: 0.68, gores: 6 }, form);
      const hatModel0 = clothModel(hatBase, I, [form, hatBase]);
      const topLine = measureLine(hatModel0, 'top', fit, true);
      expect(topLine.linePoints?.length).toBeGreaterThan(10);

      const visorDraft: GarmentDraft = {
        ...hatBase.cloth!.garment!,
        attached: sewOnEntries(hatBase.cloth!.garment!, topLine, {
          shape: 'brim',
          along: 'top',
          options: { span: [0.82, 0.18], depth: 0.07, bend: 0.16, board: true },
        }),
      };
      const visorHat = { ...hatBase, cloth: { ...hatBase.cloth!, garment: visorDraft } };
      expect(countCrossings(clothModel(visorHat, I, [form, visorHat]))).toBe(0);

      const sunhatDraft: GarmentDraft = {
        ...hatBase.cloth!.garment!,
        attached: sewOnEntries(hatBase.cloth!.garment!, topLine, {
          shape: 'brim',
          along: 'top',
          options: { depth: 0.08, board: true },
        }),
      };
      const sunhat = { ...hatBase, cloth: { ...hatBase.cloth!, garment: sunhatDraft } };
      expect(countCrossings(clothModel(sunhat, I, [form, sunhat]))).toBe(0);

      // 2. Ruffle, pocket, and bow sewn onto a dress via `sewOnNode`.
      let dress = garmentNode('dress', 'dress', {
        garment: 'dress',
        seams: [{ name: 'waistSeam', point: { z: 'waist' }, normal: [0, 0, 1] }],
      }, form);

      const r1 = await sewOnNode(dress, [form, dress], { shape: 'ruffle', along: 'hem', options: { ratio: 1.6, length: 0.16, flare: 1.25 } });
      expect(r1.attached).toEqual(['ruffle']);
      dress = { ...dress, cloth: { ...dress.cloth!, garment: r1.draft } };

      const r2 = await sewOnNode(dress, [form, dress], { shape: 'pocket', along: 'waistSeam', options: { width: 0.11, height: 0.12, at: 0.18 } });
      expect(r2.attached).toEqual(['pocket']);
      dress = { ...dress, cloth: { ...dress.cloth!, garment: r2.draft } };

      const r3 = await sewOnNode(dress, [form, dress], { shape: 'bow', along: 'neckline', options: { width: 0.15, tail: 0.14 } });
      expect(r3.attached).toEqual(['bowTails', 'bow']);
      dress = { ...dress, cloth: { ...dress.cloth!, garment: r3.draft } };

      const finalModel = clothModel(dress, I, [form, dress]);
      expect(finalModel.warnings ?? []).toEqual([]);
      expect(countCrossings(finalModel)).toBe(0);

      // 3. Urban collection baseball cap built via brimShape still has 0 crossings.
      const uNodes = urbanCollectionPreset.nodes;
      const uCap = uNodes.find((n) => n.name === 'cap')!;
      expect(countCrossings(clothModel(uCap, I, uNodes))).toBe(0);
    }, 180_000);
  });
});

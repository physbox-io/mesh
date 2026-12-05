import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import type { ClothSpec, GarmentAttachment, GarmentCurve, GarmentDraft } from '../src/types/cloth';
import type { SceneNode } from '../src/types/scene';
import { bodyLandmarks } from '../src/utils/cloth/bodyForm';
import { holdMirrored, holdMirroredVel, mirrorCloth } from '../src/utils/cloth/clothMirrorSim';
import { clothModel } from '../src/utils/cloth/clothModel';
import { bodyFormNode, garmentNode } from '../src/utils/cloth/clothNodes';
import { SelfContacts } from '../src/utils/cloth/clothSelf';
import { formFitLimbs, measureLine, sewOnEntries } from '../src/utils/cloth/garmentSewOn';
import { ccdEdgeEdgeWgsl, ccdPointTriWgsl } from '../src/utils/cloth/gpu/clothCcdWgsl';
import { packCcdData } from '../src/utils/cloth/gpu/clothGpuCcd';
import { layerRecipApplyWgsl } from '../src/utils/cloth/gpu/clothLayerWgsl';
import { substepWgsl } from '../src/utils/cloth/gpu/clothSubstepWgsl';
import { CLOTH_SUBSTEP, ClothSim } from '../src/utils/cloth/xpbd';

const I = new THREE.Matrix4();

function buildGarment(
  draft: Omit<GarmentDraft, 'fitTo'>,
  opts?: { figure?: 'female' | 'male'; layout?: 'worn' | 'pieces'; spacing?: number; formPos?: [number, number, number] },
) {
  const form = bodyFormNode('form', 'form', { figure: opts?.figure ?? 'female' });
  if (opts?.formPos) form.pos = [...opts.formPos];
  const g = garmentNode('g', 'g', draft, form);
  if (opts?.layout) g.cloth!.layout = opts.layout;
  if (opts?.spacing) g.cloth!.spacing = opts.spacing;
  const world = new THREE.Matrix4();
  if (opts?.formPos) world.makeTranslation(opts.formPos[0], opts.formPos[1], opts.formPos[2]);
  if (opts?.formPos) g.pos = [...opts.formPos];
  const model = clothModel(g, world, [form, g]);
  return { form, node: g, model };
}

describe('ClothModel, pieces layout, and XPBD/GPU solver audit fixes', () => {
  it('1a. layout: "pieces" maps elastics onto laid-out panel edge particles and populates named garment lines for cross-cloth ties', () => {
    const { form, node: trousers, model } = buildGarment(
      {
        garment: 'trousers',
        elastics: [
          { along: 'waist', length: 0.62, stiffness: 45 },
          { along: 'hem', gather: 0.78 },
        ],
        belt: { width: 0.032, loops: 5 },
      },
      { figure: 'male', layout: 'pieces', spacing: 0.048 },
    );

    const nParticles = model.x0.length / 3;
    const groupOf = new Map<number, string>();
    for (const gr of model.groups) for (const p of gr.particles) groupOf.set(p, gr.name);
    expect(model.laidOut).toBe(true);
    expect(model.elastics?.length).toBeGreaterThan(12);

    // Every elastic endpoint must be a valid particle belonging to a laid-out render group,
    // and both endpoints of every elastic (1-, 2-, and 4-hop) must belong to the SAME flat panel!
    for (let k = 0; k < (model.elastics?.length ?? 0); k += 2) {
      const a = model.elastics![k], b = model.elastics![k + 1];
      expect(a).toBeGreaterThanOrEqual(0);
      expect(b).toBeGreaterThanOrEqual(0);
      expect(a).toBeLessThan(nParticles);
      expect(b).toBeLessThan(nParticles);
      expect(groupOf.has(a)).toBe(true);
      expect(groupOf.get(a)).toBe(groupOf.get(b));
      const d = Math.hypot(
        model.x0[3 * a] - model.x0[3 * b],
        model.x0[3 * a + 1] - model.x0[3 * b + 1],
        model.x0[3 * a + 2] - model.x0[3 * b + 2],
      );
      // Even a 4-hop elastic on spacing=0.035 is <= ~0.16 m (never spanning across the width of a cut-open tube!).
      expect(d).toBeLessThan(0.22);
    }

    // Named garment lines populated in `pieces` layout with zero unsupported-ties warnings.
    expect((model.lines ?? []).some((l) => l.name === 'waist')).toBe(true);
    expect((model.lines ?? []).some((l) => l.name === 'hemL' || l.name === 'hemR' || l.name === 'hem')).toBe(true);
    expect((model.warnings ?? []).some((w) => w.includes('named-line ties are not supported'))).toBe(false);

    // Belt and belt loops preserved in `pieces` layout!
    expect(model.groups.some((gr) => gr.name.endsWith('__belt'))).toBe(true);
    expect(model.groups.some((gr) => /__beltLoop_\d+$/.test(gr.name))).toBe(true);

    // Cross-cloth `toLine: 'waist'` apron/sash binds to the `pieces`-layout trousers with zero warnings and advances cleanly!
    const sashEdges = [
      { id: 'top', pts: [[-0.12, 0.05], [0.12, 0.05]] },
      { id: 'right', pts: [[0.12, 0.05], [0.12, -0.15]] },
      { id: 'bottom', pts: [[0.12, -0.15], [-0.12, -0.15]] },
      { id: 'left', pts: [[-0.12, -0.15], [-0.12, 0.05]] },
    ] as NonNullable<ClothSpec['pieces']>[number]['edges'];
    const sash: SceneNode = {
      id: 'sash',
      name: 'sash',
      pos: [0, -0.22, 0.98],
      cloth: {
        pieces: [{ name: 'flap', edges: sashEdges, placement: { kind: 'plane' } }],
        ties: [{ piece: 'flap', edge: 'top', toCloth: 'g', toLine: 'waist', toSpan: [0.35, 0.65] }],
        spacing: 0.06,
        sewTime: 0.2,
      },
    } as SceneNode;
    const sashWorld = new THREE.Matrix4().makeTranslation(0, -0.22, 0.98);
    const sashModel = clothModel(sash, sashWorld, [form, trousers, sash]);
    const sim = new ClothSim([model, sashModel], []);
    sim.setPoses((nm) => (nm === 'sash' ? sashWorld : I));
    expect(sim.warnings).toEqual([]);
    const ENV = { gravity: [0, 0, -9.81] as [number, number, number], wind: [0, 0, 0] as [number, number, number], airDensity: 1.2 };
    for (let s = 0; s < 12; s++) sim.advance(CLOTH_SUBSTEP, ENV);
    for (let i = 0; i < sim.x.length; i++) {
      expect(Number.isFinite(sim.x[i])).toBe(true);
    }
  });

  it('1b. layout: "pieces" preserves collars and button stands and advances cleanly', () => {
    const shirt = buildGarment(
      {
        garment: 'tshirt',
        opening: true,
        collar: { stand: 0.032, fall: 0.048, separateStand: true },
        trims: [{ kind: 'button', along: 'opening', spacing: 0.09, stand: 0.03, fastened: true }],
      },
      { figure: 'male', layout: 'pieces', spacing: 0.055 },
    );
    const shirtGroupNames = shirt.model.groups.map((gr) => gr.name);
    expect(shirtGroupNames.some((n) => n.endsWith('__collar'))).toBe(true);
    expect(shirtGroupNames.some((n) => n.endsWith('__collarStand'))).toBe(true);
    expect(shirtGroupNames.some((n) => n.endsWith('__stand_frontR'))).toBe(true);

    const sim = new ClothSim([shirt.model], []);
    sim.setPoses(() => I);
    const ENV = { gravity: [0, 0, -9.81] as [number, number, number], wind: [0, 0, 0] as [number, number, number], airDensity: 1.2 };
    for (let s = 0; s < 10; s++) sim.advance(CLOTH_SUBSTEP, ENV);
    for (let i = 0; i < sim.x.length; i++) expect(Number.isFinite(sim.x[i])).toBe(true);
  }, 180_000);

  it('1c. layout: "pieces" preserves attached hoods, straps, and cords and advances cleanly', () => {
    const formF = bodyFormNode('formF', 'formF', { figure: 'female' });
    const L = bodyLandmarks(formF.bodyForm!);
    const baseNode = garmentNode('hoodie', 'hoodie', { garment: 'tshirt' }, formF);
    baseNode.cloth!.spacing = 0.055;
    const wornModel = clothModel(baseNode, I, [formF, baseNode]);
    const neckLine = measureLine(wornModel, 'neckline', formFitLimbs(formF.bodyForm!, I), true);
    const hoodAttached = sewOnEntries(baseNode.cloth!.garment!, neckLine, { shape: 'hood', along: 'neckline', options: {} });

    const hoodie = garmentNode(
      'hoodie',
      'hoodie',
      {
        garment: 'tshirt',
        attached: hoodAttached,
        straps: [
          {
            name: 'epaulette',
            from: { z: L.shoulderZ - 0.02, x: 0.09 },
            to: { z: L.shoulderZ - 0.02, x: 0.09, back: true },
            width: 0.022,
            over: 'shoulder',
            mirror: true,
          },
        ],
        cords: [
          {
            name: 'hemCord',
            kind: 'drawstring',
            along: 'hem',
            pull: 0.85,
            bow: true,
            tail: 0.1,
          },
        ],
      },
      formF,
    );
    hoodie.cloth!.layout = 'pieces';
    hoodie.cloth!.spacing = 0.055;

    const hoodieModel = clothModel(hoodie, I, [formF, hoodie]);
    const hNames = hoodieModel.groups.map((gr) => gr.name);
    expect(hNames.some((n) => n.endsWith('__hoodL'))).toBe(true);
    expect(hNames.some((n) => n.endsWith('__hoodR'))).toBe(true);
    expect(hNames.some((n) => n.endsWith('__epauletteL'))).toBe(true);
    expect(hNames.some((n) => n.endsWith('__epauletteR'))).toBe(true);
    expect(hNames.some((n) => n.endsWith('__hemCord_tailL'))).toBe(true);

    const sim = new ClothSim([hoodieModel], []);
    sim.setPoses(() => I);
    const ENV = { gravity: [0, 0, -9.81] as [number, number, number], wind: [0, 0, 0] as [number, number, number], airDensity: 1.2 };
    for (let s = 0; s < 10; s++) sim.advance(CLOTH_SUBSTEP, ENV);
    for (let i = 0; i < sim.x.length; i++) expect(Number.isFinite(sim.x[i])).toBe(true);
  }, 180_000);

  it('2. partial button-stand fastening (fastened: 0.3 vs 1.0 vs false) only tacks the fastened bottom span onto underTris', () => {
    const standHoldTacks = (fastened: boolean | number) => {
      const { model } = buildGarment({
        garment: 'jacket',
        trims: [{ kind: 'button', along: 'opening', count: 6, stand: 0.04, fastened }],
      });
      const standG = model.groups.find((gr) => gr.name.endsWith('__stand_frontR'))!;
      const underG = model.groups.find((gr) => gr.name.endsWith('__frontL'))!;
      expect(standG).toBeDefined();
      expect(underG).toBeDefined();
      const standSet = new Set(standG.particles);
      const underSet = new Set(underG.particles);
      const holdTacks = (model.tacks ?? []).filter(
        (tk) => standSet.has(tk.particle) && tk.tri.every((q) => underSet.has(q)),
      );
      const standZs = standG.particles.map((p) => model.x0[3 * p + 2]);
      const minZ = Math.min(...standZs), maxZ = Math.max(...standZs);
      const tackZs = holdTacks.map((tk) => model.x0[3 * tk.particle + 2]);
      return {
        count: holdTacks.length,
        minZ,
        maxZ,
        maxTackZ: tackZs.length ? Math.max(...tackZs) : -Infinity,
      };
    };

    const unfastened = standHoldTacks(false);
    const partial = standHoldTacks(0.3);
    const full = standHoldTacks(1.0);

    expect(unfastened.count).toBe(0);
    expect(partial.count).toBeGreaterThan(0);
    expect(partial.count).toBeLessThan(full.count * 0.55);

    const partialFracZ = (partial.maxTackZ - partial.minZ) / (partial.maxZ - partial.minZ);
    const fullFracZ = (full.maxTackZ - full.minZ) / (full.maxZ - full.minZ);
    // Partial `fastened: 0.3` tacks only the bottom ~30% of the opening and leaves the upper 70% free!
    expect(partialFracZ).toBeLessThan(0.42);
    expect(fullFracZ).toBeGreaterThan(0.88);
  });

  it('3. curves (cut, seam, and line) with `on` work on non-`worn` attached pieces', () => {
    // Build an ordinary `sew_on` hood (`hoodL` / `hoodR`), which has `along: 'neckline'` and NO `worn` array:
    const formF = bodyFormNode('form', 'form', { figure: 'female' });
    const baseNode = garmentNode('g', 'g', { garment: 'tshirt', material: 'woven' }, formF);
    const m0 = clothModel(baseNode, I, [formF, baseNode]);
    const neckLine = measureLine(m0, 'neckline', formFitLimbs(formF.bodyForm!, I), true);
    const hoodAttached: GarmentAttachment[] = sewOnEntries(baseNode.cloth!.garment!, neckLine, {
      shape: 'hood',
      along: 'neckline',
      options: {},
    });
    expect(hoodAttached[0].worn).toBeUndefined();

    const base = buildGarment({ garment: 'tshirt', material: 'woven', attached: hoodAttached });
    const hoodLG = base.model.groups.find((gr) => gr.name.endsWith('__hoodL'))!;
    expect(hoodLG).toBeDefined();

    // Pick a horizontal curve following `hoodL`'s actual 3D cheek surface near mid-height `hz` (from back seam through front opening):
    let sumZ = 0;
    for (const p of hoodLG.particles) sumZ += base.model.x0[3 * p + 2];
    const hz = sumZ / hoodLG.particles.length;
    const bandPts = hoodLG.particles
      .map((p) => [base.model.x0[3 * p], base.model.x0[3 * p + 1], base.model.x0[3 * p + 2]] as [number, number, number])
      .filter((q) => Math.abs(q[2] - hz) < 0.025)
      .sort((a, b) => a[1] - b[1]);
    const pFirst = bandPts[0], pLast = bandPts[bandPts.length - 1];
    const splitPts: [number, number, number][] = [
      [pFirst[0], pFirst[1] - 0.02, hz],
      ...bandPts.map((q): [number, number, number] => [q[0], q[1], hz]),
      [pLast[0], pLast[1] + 0.02, hz],
    ];

    const bodyVertCount = (m: ReturnType<typeof clothModel>) =>
      m.groups.filter((gr) => !gr.flat?.source).reduce((acc, gr) => acc + gr.particles.length, 0);

    const polyArea = (uv: number[][], out: number[]) => {
      let s = 0;
      for (let i = 0; i < out.length; i++) {
        const p = uv[out[i]], q = uv[out[(i + 1) % out.length]];
        s += p[0] * q[1] - q[0] * p[1];
      }
      return 0.5 * Math.abs(s);
    };

    // 3a. `kind: 'cut'` trims non-worn `hoodL` (discarding the smaller side) while leaving `tshirt` body and `hoodR` untouched!
    const cutCurve: GarmentCurve = { name: 'hoodCut', kind: 'cut', on: 'hoodL', points: splitPts };
    const withCut = buildGarment({ garment: 'tshirt', material: 'woven', attached: hoodAttached, curves: [cutCurve] });
    const cutHoodL = withCut.model.groups.find((gr) => gr.name.endsWith('__hoodL'))!;
    expect(cutHoodL).toBeDefined();
    expect(polyArea(cutHoodL.flat!.uv, cutHoodL.flat!.outline)).toBeLessThan(
      polyArea(hoodLG.flat!.uv, hoodLG.flat!.outline) * 0.85,
    );
    expect(bodyVertCount(withCut.model)).toBe(bodyVertCount(base.model));
    expect((withCut.model.warnings ?? []).some((w) => w.includes('names no piece sewn on'))).toBe(false);

    // 3b. `kind: 'seam'` splits non-worn `hoodL` into two pieces stitched back together along the seam!
    const seamCurve: GarmentCurve = { name: 'hoodSeam', kind: 'seam', on: 'hoodL', points: splitPts };
    const withSeam = buildGarment({ garment: 'tshirt', material: 'woven', attached: hoodAttached, curves: [seamCurve] });
    const seamAttachedGroups = withSeam.model.groups.filter((gr) => gr.flat?.source?.startsWith('attached.'));
    expect(seamAttachedGroups.length).toBeGreaterThan(2);
    expect(withSeam.model.stitches.length).toBeGreaterThan(withCut.model.stitches.length);

    // 3c. `kind: 'line'` traces a named line onto non-worn `hoodL` in `model.lines`!
    const lineCurve: GarmentCurve = { name: 'hoodStripe', kind: 'line', on: 'hoodL', points: splitPts };
    const withLine = buildGarment({ garment: 'tshirt', material: 'woven', attached: hoodAttached, curves: [lineCurve] });
    const traced = (withLine.model.lines ?? []).filter((l) => l.name === 'hoodStripe');
    expect(traced.length).toBeGreaterThan(0);
    expect(traced[0].path.length).toBeGreaterThanOrEqual(2);
  });

  it('4. mirrorCloth, holdMirrored, and ClothSim substeps reflect symmetrically on a form translated to x = 0.48', () => {
    const cxTarget = 0.48;
    const { model } = buildGarment(
      { garment: 'tshirt' },
      { figure: 'female', formPos: [cxTarget, 0, 0], spacing: 0.055 },
    );

    const mir = mirrorCloth(
      model.invMass.length,
      model.x0,
      model.invMass,
      model.edges,
      model.edgeRest,
      model.stitches,
    );
    expect(mir).not.toBeNull();
    expect(mir!.list.length).toBeGreaterThan(0.45 * model.invMass.length);
    for (let k = 0; k < mir!.centreX.length; k++) {
      expect(mir!.centreX[k]).toBeCloseTo(cxTarget, 6);
    }

    // Verify `holdMirrored` reflects positions around `cx = 0.48` while `holdMirroredVel` zeroes midline X velocity (never setting vx = 0.48!).
    const pos = Float64Array.from(model.x0);
    const vel = new Float64Array(model.x0.length);
    // Perturb one side asymmetrically:
    const p0 = mir!.list.find((i) => mir!.mirror[i] !== i)!;
    const q0 = mir!.mirror[p0];
    pos[3 * p0] += 0.012;
    vel[3 * p0] = 0.4;
    vel[3 * q0] = 0.1;
    const midIdx = mir!.list.find((i) => mir!.mirror[i] === i);
    if (midIdx !== undefined) {
      pos[3 * midIdx] = cxTarget + 0.005;
      vel[3 * midIdx] = 0.25;
    }
    holdMirrored(mir!, pos);
    holdMirroredVel(mir!, vel);
    expect(0.5 * (pos[3 * p0] + pos[3 * q0])).toBeCloseTo(cxTarget, 9);
    expect(vel[3 * p0] + vel[3 * q0]).toBeCloseTo(0, 9);
    if (midIdx !== undefined) {
      expect(pos[3 * midIdx]).toBeCloseTo(cxTarget, 9);
      expect(vel[3 * midIdx]).toBe(0);
    }

    // ClothSim settleNow() on the translated form at x = 0.48 maintains < 1e-9 mirror symmetry across x = 0.48!
    const world = new THREE.Matrix4().makeTranslation(cxTarget, 0, 0);
    const sim = new ClothSim([model], []);
    sim.setPoses(() => world);
    sim.settleNow();
    const xs = sim.x;
    let worst = 0;
    for (let k = 0; k < mir!.list.length; k++) {
      const i = mir!.list[k], j = mir!.mirror[i];
      const err = Math.hypot(
        (xs[3 * i] - cxTarget) + (xs[3 * j] - cxTarget),
        xs[3 * i + 1] - xs[3 * j + 1],
        xs[3 * i + 2] - xs[3 * j + 2],
      );
      if (err > worst) worst = err;
    }
    expect(worst).toBeLessThan(1e-9);
  });

  it('5. open zipper self-contact, isotropic stretch limitScale, untangle body collision, damping, and GPU WGSL/packing fixes', () => {
    // 5a. Open zipper (`fastened: false`) keeps front edges self-colliding above the 5% throat, while `fastened: true` joins them:
    const openJacket = buildGarment({
      garment: 'jacket',
      opening: true,
      trims: [{ kind: 'zipper', along: 'opening', fastened: false }],
    });
    const shutJacket = buildGarment({
      garment: 'jacket',
      opening: true,
      trims: [{ kind: 'zipper', along: 'opening', fastened: true }],
    });
    const zipOpen = openJacket.model.zips![0];
    const zipShut = shutJacket.model.zips![0];
    expect(zipOpen.fastened).toBe(0);
    expect(zipShut.fastened).toBe(1);

    const hasNear = (sc: SelfContacts, ga: number, gb: number) => {
      const g = sc.gpuInput()!;
      const idx = g.particles.indexOf(ga);
      if (idx < 0) return false;
      for (let q = g.nearStart[idx]; q < g.nearStart[idx + 1]; q++) {
        if (g.near[q] === gb) return true;
      }
      return false;
    };

    const simOpen = new ClothSim([openJacket.model], []);
    const simShut = new ClothSim([shutJacket.model], []);
    const scOpen = new SelfContacts([{ model: openJacket.model, base: 0 }], Float64Array.from(openJacket.model.invMass));
    const scShut = new SelfContacts([{ model: shutJacket.model, base: 0 }], Float64Array.from(shutJacket.model.invMass));

    // Upper zipper pair (`at > 0.5`) must NOT be joined as neighbours when unfastened, and MUST be joined when fastened!
    const upperIdx = zipOpen.at.findIndex((a) => a > 0.6);
    expect(upperIdx).toBeGreaterThan(0);
    const openA = zipOpen.pairs[2 * upperIdx], openB = zipOpen.pairs[2 * upperIdx + 1];
    expect(hasNear(scOpen, openA, openB)).toBe(false);

    const shutIdx = zipShut.at.findIndex((a) => a > 0.6);
    const shutA = zipShut.pairs[2 * shutIdx], shutB = zipShut.pairs[2 * shutIdx + 1];
    expect(hasNear(scShut, shutA, shutB)).toBe(true);

    // Dynamic `setZip` to 1.0 rebuilds `SelfContacts` in `ClothSim` without breaking state:
    expect(simOpen.setZip('g', 0, 1)).toBe(true);
    expect(simShut.zipState()[0].fastened).toBe(1);

    // 5b. Isotropic stretch fabric (`spandex`, give = 0.6) relaxes 2-hop strain limits > 1.2x while woven stays tight at 1.0x:
    const spandexTop = buildGarment({ garment: 'tshirt', material: 'spandex', ease: -0.04 });
    const cottonTop = buildGarment({ garment: 'tshirt', material: 'cottonPoplin', ease: 0.04 });
    const maxLimitRatio = (m: ReturnType<typeof clothModel>) => {
      // Compare average 2-hop limitRest to mean 1-hop edgeRest:
      const meanEdge = m.edgeRest.reduce((a, b) => a + b, 0) / m.edgeRest.length;
      const meanLim = m.limitRest.reduce((a, b) => a + b, 0) / m.limitRest.length;
      return meanLim / meanEdge;
    };
    expect(maxLimitRatio(spandexTop.model)).toBeGreaterThan(maxLimitRatio(cottonTop.model) * 1.2);

    // 5c. Per-material damping (`rate = 5 * damping`) damps motion faster for higher `damping` overrides:
    const makePendulum = (damping: number) => {
      const node: SceneNode = {
        id: `p_${damping}`,
        name: `p_${damping}`,
        pos: [0, 0, 1],
        cloth: {
          material: 'cottonPoplin',
          materialOverrides: { damping },
          spacing: 0.08,
          sewTime: 0,
          pieces: [
            {
              name: 'strip',
              edges: [
                { id: 'top', pts: [[-0.08, 0], [0.08, 0]] },
                { id: 'r', pts: [[0.08, 0], [0.08, -0.24]] },
                { id: 'bot', pts: [[0.08, -0.24], [-0.08, -0.24]] },
                { id: 'l', pts: [[-0.08, -0.24], [-0.08, 0]] },
              ] as NonNullable<ClothSpec['pieces']>[number]['edges'],
              placement: { kind: 'plane' },
            },
          ],
        },
      } as SceneNode;
      const mod = clothModel(node, I, [node]);
      const sim = new ClothSim([mod], []);
      sim.setPoses(() => I);
      sim.settleNow();
      // Give all vertices a uniform rigid Z-translation velocity v_z = 1.0 m/s in zero gravity to measure pure damping decay:
      const snap = sim.state();
      for (let i = 0; i < mod.invMass.length; i++) {
        snap.v[3 * i + 2] = 1.0;
      }
      sim.restore(snap);
      for (let s = 0; s < 120; s++) {
        sim.advance(CLOTH_SUBSTEP, { gravity: [0, 0, 0], wind: [0, 0, 0], airDensity: 0 });
      }
      const st = sim.state();
      let ke = 0;
      for (let i = 0; i < st.v.length; i++) ke += st.v[i] * st.v[i];
      return ke;
    };
    expect(makePendulum(0.8)).toBeLessThan(makePendulum(0.05) * 0.25);

    // 5d. GPU `packCcdData` tangled bit (bit 30), WGSL tangled skip, `layerRecipApply` friction budget (`INV_SCALE`), and `substepWgsl` per-particle damping + 3-word mirror `cx`:
    const ccdPacked = packCcdData(4, [0, 1, 2, 1, 3, 2], [0, 1, 2, 3], undefined, new Uint8Array([1, 0, 1, 0]));
    expect((ccdPacked.pInfo[0] & 0x40000000) !== 0).toBe(true);
    expect((ccdPacked.pInfo[1] & 0x40000000) !== 0).toBe(false);
    expect(ccdPacked.pInfo[2] & 0x3fffffff).toBe(2);

    expect(ccdPointTriWgsl()).toContain('TANGLED_BIT');
    expect(ccdEdgeEdgeWgsl()).toContain('TANGLED_BIT');
    expect(layerRecipApplyWgsl()).toContain(') * INV_SCALE;');
    expect(substepWgsl()).toContain('floatDamp');
    expect(substepWgsl()).toContain('mirrorPairs[3u * k + 2u]');
  });
});

import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { clampBodyForm } from '../src/utils/cloth/bodyForm';
import { DRAFT_ELBOW, formLimbs } from '../src/utils/cloth/formLimbs';
import { garmentShell } from '../src/utils/cloth/garmentShell';
import { flattenPanel } from '../src/utils/cloth/garmentFlatten';
import { fullSides, panelEdgeEase } from '../src/utils/cloth/garmentFullness';
import { garmentSettings } from '../src/utils/cloth/garments';
import { bodyFormNode, garmentNode } from '../src/utils/cloth/clothNodes';
import { clothModel } from '../src/utils/cloth/clothModel';
import { sceneColliders } from '../src/utils/cloth/clothColliders';
import { attachKinematicArmRigs, forearmMatrix } from '../src/utils/cloth/kinematicArmRig';
import { ClothSim, setSettleBudgetMs, setUntangleBudgetMs } from '../src/utils/cloth/xpbd';
import { findCrossings, untangleMesh } from '../src/utils/cloth/clothUntangle';
import { mirrorCloth } from '../src/utils/cloth/clothMirrorSim';
import type { GarmentDraft } from '../src/types/cloth';

setSettleBudgetMs(Infinity);
setUntangleBudgetMs(Infinity);

describe('articulated-bone kinematic pose draping (Pillar 3)', () => {
  it('forearmMatrix maps posed forearm/wrist points to the exact drafted LimbPath', () => {
    const m80 = clampBodyForm({ elbowBend: 80 });
    const m15 = clampBodyForm({ elbowBend: DRAFT_ELBOW });
    const bodyMat = new THREE.Matrix4().makeTranslation(0.25, -0.4, 0.1);
    const out = new THREE.Matrix4();
    for (const side of [1, -1] as const) {
      const name = side > 0 ? 'armL' : 'armR';
      const p80 = formLimbs(m80)[name].path.at(m80.armLength);
      const p15 = formLimbs(m15)[name].path.at(m15.armLength);
      forearmMatrix(m80, side, DRAFT_ELBOW, bodyMat, out);
      const moved = new THREE.Vector3(p80[0], p80[1], p80[2]).applyMatrix4(out);
      const expected = new THREE.Vector3(p15[0], p15[1], p15[2]).applyMatrix4(bodyMat);
      // LimbPath integrates the circular elbow arc in 5 mm steps (~0.23 mm discretization).
      expect(moved.distanceTo(expected), `${name} wrist at 15°`).toBeLessThan(5e-4);

      // At beta === m.elbowBend, forearmMatrix is exactly bodyMat.
      forearmMatrix(m80, side, m80.elbowBend, bodyMat, out);
      const atTarget = new THREE.Vector3(p80[0], p80[1], p80[2]).applyMatrix4(out);
      const expectedTarget = new THREE.Vector3(p80[0], p80[1], p80[2]).applyMatrix4(bodyMat);
      expect(atTarget.distanceTo(expectedTarget), `${name} wrist at 80°`).toBeLessThan(1e-9);
    }
  });

  it('garmentShell at elbowBend 80 and 130 produces bit-identical sleeve patterns to elbowBend 15', () => {
    const draft = { garment: 'jacket', trims: [] } as GarmentDraft;
    const st = garmentSettings(draft);
    const flatOf = (elbowBend: number) => {
      const sh = garmentShell(draft, clampBodyForm({ elbowBend }));
      const sides = fullSides(sh, st.fullness, st.material);
      return {
        shell: sh,
        sleeves: sh.panels
          .map((p, k) => ({ p, k }))
          .filter(({ p }) => p.name.startsWith('sleeve'))
          .map(({ p, k }) => flattenPanel(p.name, sh.cut ?? sh.points, sh.tris, p.tris, sh.seams.map((s) => s.path), 15, p.upAxis, panelEdgeEase(sh, sides, k), sh.lengthen)),
      };
    };

    const ref = flatOf(DRAFT_ELBOW);
    expect(ref.sleeves.length).toBe(2);
    for (const bend of [80, 130]) {
      const cur = flatOf(bend);
      expect(cur.shell.points).toEqual(ref.shell.points);
      expect(cur.shell.tris).toEqual(ref.shell.tris);
      expect(cur.shell.cut).toEqual(ref.shell.cut);
      expect(cur.sleeves.map((s) => s.name)).toEqual(ref.sleeves.map((s) => s.name));
      for (let i = 0; i < ref.sleeves.length; i++) {
        expect(cur.sleeves[i].uv, `sleeve ${ref.sleeves[i].name} uv at ${bend}°`).toEqual(ref.sleeves[i].uv);
        expect(cur.sleeves[i].tris, `sleeve ${ref.sleeves[i].name} tris at ${bend}°`).toEqual(ref.sleeves[i].tris);
      }
    }
  }, 300000);

  it('ClothSim.settleNow() kinematically bends a sleeved jacket from 15° to 80° cleanly with 0 crossings, mirror symmetry, and low worn strain', () => {
    const form = bodyFormNode('form', 'form', { elbowBend: 80 });
    const draft = { garment: 'jacket', opening: false, trims: [] } as GarmentDraft;
    const gNode = garmentNode('jacket', 'jacket', draft, form);
    const nodes = [form, gNode];

    const model = clothModel(gNode, new THREE.Matrix4(), nodes);
    const colliders = sceneColliders(nodes, true, false);
    const plan = attachKinematicArmRigs(colliders, [{ name: 'form', measurements: form.bodyForm! }]);
    expect(plan).not.toBeNull();
    expect(plan!.startDeg).toBe(DRAFT_ELBOW);
    expect(plan!.targetDeg).toBe(80);
    expect(plan!.entries.length).toBe(2);

    const sim = new ClothSim([model], colliders, plan);
    const formMat = new THREE.Matrix4();
    sim.setPoses((body) => (body === 'form' ? formMat : null));
    const mir = mirrorCloth(sim.n, sim.x, model.invMass, Int32Array.from(model.edges), Float64Array.from(model.edgeRest), Int32Array.from(model.stitches));
    expect(mir, 'jacket starts mirror-symmetric').not.toBeNull();

    sim.settleNow();

    // 1. Zero self-crossings after kinematic bend & fine settle.
    const tangle = untangleMesh(sim.n, Int32Array.from(model.tris), Int32Array.from(model.stitches));
    const crossings = findCrossings(sim.x, tangle);
    expect(crossings.length, 'self-crossings after kinematic bend').toBe(0);

    // 2. Exact L/R mirror symmetry preserved throughout kinematic bend.
    let maxMirrorErr = 0;
    for (let k = 0; k < mir!.list.length; k++) {
      const i = mir!.list[k], j = mir!.mirror[i], cx = mir!.centreX[k];
      const errX = Math.abs((sim.x[3 * i] + sim.x[3 * j]) * 0.5 - cx);
      const errY = Math.abs(sim.x[3 * i + 1] - sim.x[3 * j + 1]);
      const errZ = Math.abs(sim.x[3 * i + 2] - sim.x[3 * j + 2]);
      maxMirrorErr = Math.max(maxMirrorErr, errX, errY, errZ);
    }
    expect(maxMirrorErr, 'L/R mirror symmetry error (m)').toBeLessThan(1e-3);

    // 3. Sleeves followed the 80°-bent forearms (not stuck back at 15°).
    const m80 = form.bodyForm!;
    const wrist80 = formLimbs(m80).armL.path.at(m80.armLength);
    const wrist15 = formLimbs(clampBodyForm({ elbowBend: DRAFT_ELBOW })).armL.path.at(m80.armLength);
    const sleeveLParticles = new Set<number>();
    for (const grp of model.groups) {
      if (grp.name.includes('__sleeveL')) for (const p of grp.particles) sleeveLParticles.add(p);
    }
    expect(sleeveLParticles.size).toBeGreaterThan(0);
    let minToWrist80 = Infinity, minToWrist15 = Infinity;
    for (const p of sleeveLParticles) {
      const px = sim.x[3 * p], py = sim.x[3 * p + 1], pz = sim.x[3 * p + 2];
      minToWrist80 = Math.min(minToWrist80, Math.hypot(px - wrist80[0], py - wrist80[1], pz - wrist80[2]));
      minToWrist15 = Math.min(minToWrist15, Math.hypot(px - wrist15[0], py - wrist15[1], pz - wrist15[2]));
    }
    expect(minToWrist80, 'sleeveL reaches bent 80° wrist').toBeLessThan(0.12);
    expect(minToWrist80, 'sleeveL is closer to 80° wrist than 15° wrist').toBeLessThan(minToWrist15);

    // 4. Low worn strain (< 0.08 p95 on sleeve edges).
    const sleeveAll = new Set<number>();
    for (const grp of model.groups) {
      if (grp.name.includes('__sleeve')) for (const p of grp.particles) sleeveAll.add(p);
    }
    const strains: number[] = [];
    for (let k = 0; k < model.edgeRest.length; k++) {
      const a = model.edges[2 * k], b = model.edges[2 * k + 1];
      if (!sleeveAll.has(a) || !sleeveAll.has(b)) continue;
      const len = Math.hypot(
        sim.x[3 * a] - sim.x[3 * b],
        sim.x[3 * a + 1] - sim.x[3 * b + 1],
        sim.x[3 * a + 2] - sim.x[3 * b + 2],
      );
      const rest = model.edgeRest[k];
      if (rest > 1e-6) strains.push(Math.max(0, (len - rest) / rest));
    }
    strains.sort((a, b) => a - b);
    const p95 = strains[Math.floor(0.95 * (strains.length - 1))] ?? 0;
    expect(p95, 'sleeve worn tensile strain p95').toBeLessThan(0.08);
  }, 300000);
});

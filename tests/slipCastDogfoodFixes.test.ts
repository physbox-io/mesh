import { describe, it, expect } from 'vitest';
import type { Manifold, ManifoldToplevel } from 'manifold-3d';
import { loadManifold } from '../src/utils/sculptCut';
import { buildSlipMold, DEFAULT_SLIP_MOLD_OPTIONS } from '../src/utils/slipCastMold';
import { simulateSlipCast } from '../src/utils/slipCastSimulation';
import { slipCastInput } from '../src/utils/slipMoldActions';
import { analyzeMesh, weldByPosition } from '../src/utils/meshIntegrity';
import { analyseDfm } from '../src/utils/dfm';
import type { SceneGraph } from '../src/types/scene';

function manifoldToSoup(m: Manifold): Float64Array {
  const mesh = m.getMesh();
  const numTri = mesh.triVerts.length / 3;
  const out = new Float64Array(numTri * 9);
  for (let t = 0; t < numTri; t++) {
    for (let k = 0; k < 3; k++) {
      const vi = mesh.triVerts[t * 3 + k];
      out[t * 9 + k * 3] = mesh.vertProperties[vi * mesh.numProp];
      out[t * 9 + k * 3 + 1] = mesh.vertProperties[vi * mesh.numProp + 1];
      out[t * 9 + k * 3 + 2] = mesh.vertProperties[vi * mesh.numProp + 2];
    }
  }
  return out;
}

describe('Slip-Cast Ceramic Molds dogfood fixes', () => {
  it('axisymmetric vase with recessed foot ring has zero false-positive side undercut when base plug is active', async () => {
    const wasm = await loadManifold();
    const profile: [number, number][] = [
      [0.01, 4], [17, 4], [18, 0], [23, 0],
      [25, 10], [33, 28], [36, 46], [33, 64],
      [22, 80], [16, 92], [18, 104], [20, 110],
      [16, 110], [14, 103], [12, 92], [18, 79],
      [29, 63], [32, 46], [29, 29], [20, 12], [0.01, 9],
    ];
    const cs = new wasm.CrossSection([profile]);
    const vase = wasm.Manifold.revolve(cs, 48);
    const mold = buildSlipMold(wasm, manifoldToSoup(vase), {
      ...DEFAULT_SLIP_MOLD_OPTIONS,
      sides: 'auto',
      base: 'auto',
      slip: 'porcelain-slip',
      splitCase: true,
    });
    expect(mold.report.sides).toBe(2);
    expect(mold.report.base).toBe(true);
    expect(mold.report.undercutMm2).toBe(0);
    const assertFloat32Watertight = (positions: ArrayLike<number>, faces: ArrayLike<number>) => {
      const m = new Float32Array(positions.length);
      for (let i = 0; i < positions.length; i++) m[i] = positions[i] / 1000;
      const welded = weldByPosition(m, faces);
      const integrity = analyzeMesh(welded.positions, welded.faces);
      expect(integrity.closed).toBe(true);
      expect(integrity.nonManifoldEdges).toBe(0);
    };
    for (const p of mold.pieces) {
      expect(p.undercutMm2).toBe(0);
      expect(analyzeMesh(p.plaster.positions, p.plaster.faces).closed).toBe(true);
      assertFloat32Watertight(p.plaster.positions, p.plaster.faces);
      for (const cp of p.caseParts) {
        assertFloat32Watertight(cp.mesh.positions, cp.mesh.faces);
      }
    }
    const cast = simulateSlipCast(wasm, slipCastInput(mold), 4);
    expect(analyzeMesh(Array.from(cast.mesh.positions), Array.from(cast.mesh.faces)).closed).toBe(true);
    assertFloat32Watertight(cast.mesh.positions, cast.mesh.faces);
    expect(cast.sizeMm[2]).toBeCloseTo(110, 0);
    vase.delete();
    cs.delete();
  }, 60000);

  it('spareAtMm places the spare at the requested mold-frame point on a wide top', async () => {
    const wasm = await loadManifold();
    const base = wasm.Manifold.cube([120, 40, 50], true).translate([0, 0, 25]);
    const mold = buildSlipMold(wasm, manifoldToSoup(base), {
      ...DEFAULT_SLIP_MOLD_OPTIONS,
      sides: 2,
      base: false,
      fillInside: false,
      shrinkPercent: 0,
      spareAtMm: [40, 0],
    });
    expect(mold.report.spareAtMm[0]).toBeCloseTo(40, 1);
    expect(mold.report.spareAtMm[2]).toBeCloseTo(50, 0);
    base.delete();
  }, 60000);

  it('draftDeg on a helical fluted vessel does not distort front-facing flutes into undercuts', async () => {
    const wasm = await loadManifold();
    const segs = 96;
    const pts: [number, number][] = [];
    for (let i = 0; i < segs; i++) {
      const th = (i / segs) * 2 * Math.PI;
      const r = 27 + 0.85 * Math.cos(16 * th);
      pts.push([r * Math.cos(th), r * Math.sin(th)]);
    }
    const cs = new wasm.CrossSection([pts]);
    const fluted = wasm.Manifold.extrude(cs, 50, 24, 90);
    const soup = manifoldToSoup(fluted);
    const baseOpts = {
      ...DEFAULT_SLIP_MOLD_OPTIONS,
      sides: 3 as const,
      base: false as const,
      fillInside: false,
      shrinkPercent: 0,
      splitCase: false,
    };
    const undrafted = buildSlipMold(wasm, soup, { ...baseOpts, draftDeg: 0 });
    const drafted = buildSlipMold(wasm, soup, { ...baseOpts, draftDeg: 2 });
    expect(undrafted.report.undercutMm2).toBe(0);
    expect(drafted.report.undercutMm2).toBeLessThan(10);
    fluted.delete();
    cs.delete();
  }, 60000);

  it('cast DFM undercut finding recommends Slip Cast Plaster Mold when castMaterial is a ceramic slip', () => {
    const totemScene: SceneGraph = {
      nodes: [
        { id: 'foot', name: 'foot', type: 'body', pos: [0, 0, 0.01], geoms: [{ name: 'g', type: 'box', size: [0.06, 0.06, 0.01] }], joints: [], children: [] },
        { id: 'waist', name: 'waist', type: 'body', pos: [0, 0, 0.04], geoms: [{ name: 'g', type: 'box', size: [0.01, 0.01, 0.02] }], joints: [], children: [] },
        { id: 'cap', name: 'cap', type: 'body', pos: [0, 0, 0.07], geoms: [{ name: 'g', type: 'box', size: [0.06, 0.06, 0.01] }], joints: [], children: [] },
      ],
    };
    const slipReport = analyseDfm(totemScene, 'cast', { asPlaced: true, castMaterial: 'stoneware-slip' });
    const slipFinding = slipReport.findings.find((f) => f.id === 'cast_undercut');
    expect(slipFinding).toBeDefined();
    expect(slipFinding!.fix).toContain('Slip Cast Plaster Mold');
    expect(slipFinding!.actions?.[0]).toMatchObject({ kind: 'open_fab', modal: 'mold', moldTab: 'slip' });

    const resinReport = analyseDfm(totemScene, 'cast', { asPlaced: true, castMaterial: 'epoxy' });
    const resinFinding = resinReport.findings.find((f) => f.id === 'cast_undercut');
    expect(resinFinding).toBeDefined();
    expect(resinFinding!.fix).toContain('Silicone Pour Box');
  });

  it('sides=auto picks 2 sides along Y=0 for a symmetric 10-flute handled pitcher without trapping lumps', async () => {
    const wasm = await loadManifold();
    const buildPitcher = (phase: number) => {
      const layers = 24, segs = 120, H = 140;
      const profileR = (t: number) => {
        if (t < 0.4) return 30 + 16 * Math.sin((t / 0.4) * (Math.PI / 2));
        if (t < 0.82) return 46 - 20 * (0.5 - 0.5 * Math.cos(((t - 0.4) / 0.42) * Math.PI));
        return 26 + 4 * ((t - 0.82) / 0.18);
      };
      const fluteEnv = (t: number) => Math.sin(Math.min(1, Math.max(0, (t - 0.08) / 0.65)) * Math.PI);
      const verts: number[] = [0, 0, 0, 0, 0, H];
      const tris: number[] = [];
      for (let iz = 0; iz <= layers; iz++) {
        const t = iz / layers;
        const z = t * H;
        const baseR = profileR(t);
        const amp = 1.5 * fluteEnv(t);
        for (let is = 0; is < segs; is++) {
          const th = (is / segs) * 2 * Math.PI;
          const r = baseR + amp * Math.cos(10 * th + phase);
          verts.push(r * Math.cos(th), r * Math.sin(th), z);
        }
      }
      const ring = (iz: number, is: number) => 2 + iz * segs + (is % segs);
      for (let is = 0; is < segs; is++) tris.push(0, ring(0, is + 1), ring(0, is));
      for (let is = 0; is < segs; is++) tris.push(1, ring(layers, is), ring(layers, is + 1));
      for (let iz = 0; iz < layers; iz++) {
        for (let is = 0; is < segs; is++) {
          const a = ring(iz, is), b = ring(iz, is + 1), c = ring(iz + 1, is + 1), d = ring(iz + 1, is);
          tris.push(a, b, c, a, c, d);
        }
      }
      const mesh = new wasm.Mesh({ numProp: 3, vertProperties: Float32Array.from(verts), triVerts: Uint32Array.from(tris) });
      mesh.merge();
      const body = new wasm.Manifold(mesh);
      const handle = wasm.Manifold.cylinder(10, 36, 36, 48)
        .subtract(wasm.Manifold.cylinder(12, 26, 26, 48).translate([0, 0, -1]))
        .rotate([90, 0, 0])
        .translate([36, 5, 86]);
      const sBot = wasm.Manifold.cylinder(1, 14, 14, 32).translate([-22, 0, 115]);
      const sTip = wasm.Manifold.cylinder(1, 5, 5, 32).translate([-44, 0, 142]);
      const spout = wasm.Manifold.hull([sBot, sTip]);
      return body.add(handle).add(spout);
    };

    for (const phase of [0, Math.PI]) {
      const pitcher = buildPitcher(phase);
      const mold = buildSlipMold(wasm, manifoldToSoup(pitcher), {
        ...DEFAULT_SLIP_MOLD_OPTIONS,
        sides: 'auto',
        fillInside: false,
        splitCase: false,
        shrinkPercent: 0,
        plasterMm: 15,
      });
      expect(mold.report.sides).toBe(2);
      const d = ((mold.report.splitDeg % 180) + 180) % 180;
      expect(Math.min(d, 180 - d)).toBeLessThan(5);
      expect(mold.report.warnings.some((w) => w.includes('more than one lump'))).toBe(false);
      pitcher.delete();
    }
  }, 60000);

  it('sides=auto still picks 3+ sides for genuinely multi-part vessels (3 handles, non-planar handles, deep radial lobes)', async () => {
    const wasm = await loadManifold();
    const flutedCyl = (lobes: number, amp: number, R = 42, H = 120) => {
      const segs = Math.max(96, lobes * 16);
      const pts: [number, number][] = [];
      for (let i = 0; i < segs; i++) {
        const th = (i / segs) * 2 * Math.PI;
        const r = R + amp * Math.cos(lobes * th);
        pts.push([r * Math.cos(th), r * Math.sin(th)]);
      }
      const cs = new wasm.CrossSection([pts]);
      const m = wasm.Manifold.extrude(cs, H);
      cs.delete();
      return m;
    };
    const dHandle = (w: ManifoldToplevel) => w.Manifold.cylinder(9, 26, 26, 48)
      .subtract(w.Manifold.cylinder(11, 17, 17, 48).translate([0, 0, -1]))
      .rotate([90, 0, 0])
      .translate([42, 4.5, 60]);
    const opts = {
      ...DEFAULT_SLIP_MOLD_OPTIONS,
      sides: 'auto' as const,
      fillInside: false,
      splitCase: false,
      shrinkPercent: 0,
      plasterMm: 15,
    };

    // 3 radial handles at 120°
    let threeHandles = flutedCyl(0, 0);
    for (const deg of [0, 120, 240]) threeHandles = threeHandles.add(dHandle(wasm).rotate([0, 0, deg]));
    expect(buildSlipMold(wasm, manifoldToSoup(threeHandles), opts).report.sides).toBe(3);

    // Non-planar 2 handles at 0° and 120°
    const twoHandles120 = flutedCyl(0, 0).add(dHandle(wasm)).add(dHandle(wasm).rotate([0, 0, 120]));
    expect(buildSlipMold(wasm, manifoldToSoup(twoHandles120), opts).report.sides).toBe(3);

    // Deep 3-lobed vessel
    const deep3 = flutedCyl(3, 12);
    const mDeep3 = buildSlipMold(wasm, manifoldToSoup(deep3), opts);
    expect(mDeep3.report.sides).toBe(3);
    expect(mDeep3.report.undercutMm2).toBe(0);

    // Deep 10-flute vessel (genuinely locks in 2 parts)
    const deep10 = flutedCyl(10, 5);
    const mDeep10 = buildSlipMold(wasm, manifoldToSoup(deep10), opts);
    expect(mDeep10.report.sides).toBeGreaterThanOrEqual(4);
    expect(mDeep10.report.undercutMm2).toBe(0);
  }, 60000);

  it('sides=auto rejects a lump-trapping split in favor of a lump-free split', async () => {
    const wasm = await loadManifold();
    const cyl = wasm.Manifold.cylinder(90, 40, 40, 64);
    const pocket = wasm.Manifold.cube([10, 16, 12]).translate([26, -8, 40]);
    const mouth = wasm.Manifold.cube([10, 6, 12]).translate([34, 4, 40]);
    const handle = wasm.Manifold.cylinder(14, 32, 32, 48)
      .subtract(wasm.Manifold.cylinder(16, 20, 20, 48).translate([0, 0, -1]))
      .rotate([90, 0, 0])
      .translate([-40, 7, 45]);
    const part = cyl.subtract(pocket).subtract(mouth).add(handle);
    const opts = {
      ...DEFAULT_SLIP_MOLD_OPTIONS,
      fillInside: false,
      splitCase: false,
      shrinkPercent: 0,
      plasterMm: 15,
    };
    // Forced 2-part split traps a ~960 mm³ disconnected lump inside the off-axis pocket.
    const m2 = buildSlipMold(wasm, manifoldToSoup(part), { ...opts, sides: 2 });
    expect(m2.report.warnings.some((w) => w.includes('more than one lump'))).toBe(true);
    // sides='auto' detects the trapped lump and switches to a lump-free split.
    const mAuto = buildSlipMold(wasm, manifoldToSoup(part), { ...opts, sides: 'auto' });
    expect(mAuto.report.sides).toBeGreaterThan(2);
    expect(mAuto.report.warnings.some((w) => w.includes('more than one lump'))).toBe(false);
    part.delete();
  }, 60000);
});

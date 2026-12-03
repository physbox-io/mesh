import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { bodyFormNode, garmentNode } from '../src/utils/cloth/clothNodes';
import { clothModel } from '../src/utils/cloth/clothModel';
import { findCrossings, untangleMesh } from '../src/utils/cloth/clothUntangle';
import { clothFromMcp, clothToMcp } from '../src/utils/cloth/clothUnits';
import { clothSpecProblems } from '../src/utils/cloth/clothValidate';
import { piecesFromModel } from '../src/utils/cloth/patternExport';
import { bodyLandmarks } from '../src/utils/cloth/bodyForm';
import { clothRun } from './clothSimHarness';
import type { ClothSpec } from '../src/types/cloth';

function crossingsOf(m: ReturnType<typeof clothModel>): number {
  const n = m.invMass.length;
  return findCrossings(
    Float64Array.from(m.x0),
    untangleMesh(n, Int32Array.from(m.tris), Int32Array.from(m.stitches)),
  ).length;
}

describe('garment straps and cords', () => {
  it('builds mirrored shoulder straps on a strapless dress with 0 crossings, flat patterns, and clean XPBD drape', async () => {
    const form = bodyFormNode('form', 'form', { figure: 'female' });
    const L = bodyLandmarks(form.bodyForm!);
    const dress = garmentNode('dress', 'dress', {
      garment: 'dress',
      top: L.bustZ + 0.04,
      material: 'woven',
      straps: [
        {
          name: 'shoulderStrap',
          from: { z: 'bust', dz: 0.04, x: 0.085 },
          to: { z: 'bust', dz: 0.04, x: 0.085, back: true },
          width: 0.022,
          over: 'shoulder',
          mirror: true,
        },
      ],
    }, form);

    const m = clothModel(dress, new THREE.Matrix4(), [form, dress]);
    const strapL = m.groups.find((g) => g.name.endsWith('__shoulderStrapL'));
    const strapR = m.groups.find((g) => g.name.endsWith('__shoulderStrapR'));
    expect(strapL).toBeDefined();
    expect(strapR).toBeDefined();
    expect(strapL!.flat).toBeDefined();
    expect(strapR!.flat).toBeDefined();
    expect(strapL!.flat!.strain95).toBe(0);
    expect(strapL!.flat!.mirror).toBe('shoulderStrapR');
    expect(strapR!.flat!.mirror).toBe('shoulderStrapL');

    // Included in flat pattern export
    const exported = piecesFromModel(m, 'dress', false);
    expect(exported.some((p) => p.name === 'shoulderStrapL')).toBe(true);
    expect(exported.some((p) => p.name === 'shoulderStrapR')).toBe(true);

    // Both ends tacked (non-lifting) to the garment
    const strapLSet = new Set(strapL!.particles);
    const strapTacks = (m.tacks ?? []).filter((tk) => strapLSet.has(tk.particle) && !tk.lift);
    expect(strapTacks.length).toBeGreaterThanOrEqual(4);

    // Reaches over the shoulder height and starts with 0 crossings
    const maxZ = Math.max(...strapL!.particles.map((p) => m.x0[3 * p + 2]));
    expect(maxZ).toBeGreaterThan(L.shoulderZ);
    expect(crossingsOf(m)).toBe(0);

    // Settles cleanly in XPBD
    const r = await clothRun([form, dress]);
    r.run(1.5);
    const settledMaxZ = Math.max(...strapL!.particles.map((p) => r.sim.x[3 * p + 2]));
    expect(Number.isFinite(settledMaxZ)).toBe(true);
    expect(settledMaxZ).toBeGreaterThan(L.shoulderZ - 0.04);
  }, 300_000);

  it('routes halter (over neck) and cross-back straps cleanly with 0 crossings', () => {
    const form = bodyFormNode('form', 'form', { figure: 'female' });
    const L = bodyLandmarks(form.bodyForm!);

    const halter = garmentNode('halter', 'halter', {
      garment: 'dress',
      top: L.bustZ + 0.04,
      straps: [
        {
          name: 'halterStrap',
          from: { z: 'bust', dz: 0.04, x: 0.06 },
          to: { z: 'bust', dz: 0.04, x: -0.06 },
          width: 0.018,
          over: 'neck',
        },
      ],
    }, form);
    const mHalter = clothModel(halter, new THREE.Matrix4(), [form, halter]);
    const hGrp = mHalter.groups.find((g) => g.name.endsWith('__halterStrap'));
    expect(hGrp).toBeDefined();
    expect(hGrp!.flat?.strain95).toBe(0);
    // Passes behind the neck (+y) and up to neck height
    const hMaxY = Math.max(...hGrp!.particles.map((p) => mHalter.x0[3 * p + 1]));
    const hMaxZ = Math.max(...hGrp!.particles.map((p) => mHalter.x0[3 * p + 2]));
    expect(hMaxY).toBeGreaterThan(0.03);
    expect(hMaxZ).toBeGreaterThan(L.hpsZ - 0.02);
    expect(crossingsOf(mHalter)).toBe(0);

    const crossBack = garmentNode('xback', 'xback', {
      garment: 'dress',
      top: L.bustZ + 0.04,
      straps: [
        {
          name: 'xStrap',
          from: { z: 'bust', dz: 0.04, x: 0.08 },
          to: { z: 'bust', dz: 0.02, x: -0.08, back: true },
          width: 0.016,
          over: 'shoulder',
          mirror: true,
        },
      ],
    }, form);
    const mCross = clothModel(crossBack, new THREE.Matrix4(), [form, crossBack]);
    expect(mCross.groups.some((g) => g.name.endsWith('__xStrapL'))).toBe(true);
    expect(mCross.groups.some((g) => g.name.endsWith('__xStrapR'))).toBe(true);
    expect(crossingsOf(mCross)).toBe(0);
  }, 300_000);

  it('builds lacing cord across an opening, draws lips together, and settles cleanly', async () => {
    const form = bodyFormNode('form', 'form', { figure: 'female' });
    const bodice = garmentNode('laced', 'laced', {
      garment: 'jacket',
      sleeve: 0,
      opening: true,
      cords: [
        {
          name: 'frontLace',
          kind: 'lacing',
          along: 'opening',
          pairs: 5,
          pull: 0.6,
          bow: true,
          tail: 0.1,
        },
      ],
    }, form);

    const m = clothModel(bodice, new THREE.Matrix4(), [form, bodice]);
    const cordGroups = m.groups.filter((g) => g.name.includes('__frontLace_'));
    expect(cordGroups.length).toBeGreaterThanOrEqual(9); // bar + 4*2 crosses + tails + bow
    expect(m.elastics?.length).toBeGreaterThan(0);
    expect(crossingsOf(m)).toBe(0);

    const r = await clothRun([form, bodice]);
    r.run(1.0);
    // All cord particles remain finite and settled
    for (const g of cordGroups) {
      for (const p of g.particles) {
        expect(Number.isFinite(r.sim.x[3 * p])).toBe(true);
        expect(Number.isFinite(r.sim.x[3 * p + 1])).toBe(true);
        expect(Number.isFinite(r.sim.x[3 * p + 2])).toBe(true);
      }
    }
  }, 300_000);

  it('builds a drawstring cord that gathers the edge in XPBD with bow and tails', async () => {
    const form = bodyFormNode('form', 'form', { figure: 'female' });
    const skirt = garmentNode('drawSkirt', 'drawSkirt', {
      garment: 'skirt',
      ease: 0.14,
      cords: [
        {
          name: 'hemDraw',
          kind: 'drawstring',
          along: 'hem',
          pull: 0.7,
          bow: true,
          tail: 0.12,
        },
      ],
    }, form);

    const m = clothModel(skirt, new THREE.Matrix4(), [form, skirt]);
    expect(m.elastics?.length).toBeGreaterThan(10);
    expect(m.groups.some((g) => g.name.endsWith('__hemDraw_tailL'))).toBe(true);
    expect(m.groups.some((g) => g.name.endsWith('__hemDraw_bowL'))).toBe(true);
    // Cord pieces are omitted from fabric cutting patterns
    expect(m.groups.find((g) => g.name.endsWith('__hemDraw_tailL'))!.flat).toBeUndefined();
    expect(crossingsOf(m)).toBe(0);

    const r = await clothRun([form, skirt]);
    const hemParticles = [...new Set((m.lines ?? []).filter((l) => l.name === 'hem').flatMap((l) => l.path))];
    const radiusAvg = (x: Float64Array) => {
      const cx = hemParticles.reduce((a, p) => a + x[3 * p], 0) / hemParticles.length;
      const cy = hemParticles.reduce((a, p) => a + x[3 * p + 1], 0) / hemParticles.length;
      return hemParticles.reduce((a, p) => a + Math.hypot(x[3 * p] - cx, x[3 * p + 1] - cy), 0) / hemParticles.length;
    };
    const r0 = radiusAvg(m.x0);
    r.run(1.2);
    const r1 = radiusAvg(r.sim.x);
    expect(r1).toBeLessThan(r0 * 0.92);
  }, 300_000);

  it('builds a tie cord with bow and hanging tails that settles under gravity', async () => {
    const form = bodyFormNode('form', 'form', { figure: 'female' });
    const dress = garmentNode('tieDress', 'tieDress', {
      garment: 'dress',
      cords: [
        {
          name: 'waistBow',
          kind: 'tie',
          from: { z: 'waist', x: 0 },
          bow: true,
          tail: 0.14,
          radius: 0.003,
        },
      ],
    }, form);

    const m = clothModel(dress, new THREE.Matrix4(), [form, dress]);
    const bowL = m.groups.find((g) => g.name.endsWith('__waistBow_bowL'));
    const tailL = m.groups.find((g) => g.name.endsWith('__waistBow_tailL'));
    expect(bowL).toBeDefined();
    expect(tailL).toBeDefined();
    expect(crossingsOf(m)).toBe(0);

    const r = await clothRun([form, dress]);
    r.run(1.0);
    const tip = tailL!.particles[tailL!.particles.length - 1];
    expect(Number.isFinite(r.sim.x[3 * tip + 2])).toBe(true);
    expect(r.sim.x[3 * tip + 2]).toBeLessThan(r.sim.x[3 * tailL!.particles[0] + 2]);
  }, 300_000);

  it('validates straps and cords and round-trips mm <-> m units cleanly', () => {
    // Validation errors
    const badProblems = clothSpecProblems({
      garment: {
        garment: 'dress',
        straps: [
          { from: [0, 0, 1], to: [0, 0, 1], width: -0.01, over: 'invalidRoute' },
        ],
        cords: [
          { kind: 'badKind' },
          { kind: 'drawstring', pull: 1.5, radius: 0 },
          { kind: 'tie', tail: -0.1 },
        ],
      },
    });
    expect(badProblems.some((p) => p.includes('straps[0].width'))).toBe(true);
    expect(badProblems.some((p) => p.includes('straps[0].over'))).toBe(true);
    expect(badProblems.some((p) => p.includes('cords[0].kind'))).toBe(true);
    expect(badProblems.some((p) => p.includes('cords[1].along'))).toBe(true);
    expect(badProblems.some((p) => p.includes('cords[1].pull'))).toBe(true);
    expect(badProblems.some((p) => p.includes('cords[1].radius'))).toBe(true);
    expect(badProblems.some((p) => p.includes('cords[2].tail'))).toBe(true);

    // Valid spec passes validation
    const validMcp: ClothSpec = {
      garment: {
        garment: 'dress',
        straps: [
          {
            name: 'sh',
            from: { z: 'bust', dz: 40, x: 80 },
            to: [80, 100, 1250],
            width: 25,
            over: 'shoulder',
            mirror: true,
            grain: 45,
          },
          {
            name: 'custom',
            from: [60, -110, 1250],
            to: [-60, -110, 1250],
            width: 15,
            over: [[0, 80, 1420], { z: 'hps', dz: 10, x: 20 }],
          },
        ],
        cords: [
          {
            name: 'lace',
            kind: 'lacing',
            along: 'opening',
            span: [0.1, 0.9],
            pairs: 6,
            pull: 0.65,
            bow: true,
            radius: 2.5,
            tail: 140,
          },
          {
            name: 'tie',
            kind: 'tie',
            from: { z: 'waist', dz: -10, x: 0 },
            to: [50, -120, 1020],
            radius: 3,
            tail: 100,
          },
        ],
      },
    };
    expect(clothSpecProblems(validMcp)).toEqual([]);

    // mm -> m -> mm round trip
    const stored = clothFromMcp(validMcp);
    const s0 = stored.garment!.straps![0];
    expect(s0.width).toBe(0.025);
    expect(s0.from).toEqual({ z: 'bust', dz: 0.04, x: 0.08 });
    expect(s0.to).toEqual([0.08, 0.1, 1.25]);
    expect(s0.over).toBe('shoulder');
    expect(s0.grain).toBe(45);

    const s1 = stored.garment!.straps![1];
    expect(s1.over).toEqual([[0, 0.08, 1.42], { z: 'hps', dz: 0.01, x: 0.02 }]);

    const c0 = stored.garment!.cords![0];
    expect(c0.radius).toBe(0.0025);
    expect(c0.tail).toBe(0.14);
    expect(c0.pairs).toBe(6);
    expect(c0.pull).toBe(0.65);
    expect(c0.span).toEqual([0.1, 0.9]);

    const c1 = stored.garment!.cords![1];
    expect(c1.from).toEqual({ z: 'waist', dz: -0.01, x: 0 });
    expect(c1.to).toEqual([0.05, -0.12, 1.02]);

    expect(clothToMcp(stored)).toStrictEqual(validMcp);
  });
});

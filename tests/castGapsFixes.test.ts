import { describe, it, expect } from 'vitest';
import type { SceneGraph } from '../src/types/scene';
import { generateCastPattern } from '../src/utils/castPatternExporter';
import { moldOptionsFor } from '../src/utils/moldWorkerClient';
import { addDraftToBodies } from '../src/utils/castPrep';
import { toPullZ, fromPullZ, CARDINAL_PULL_DIRECTIONS } from '../src/utils/pullAxis';

const blockScene = (sx = 0.03, sy = 0.06, sz = 0.02): SceneGraph => ({
  nodes: [
    { name: 'block', id: 'b1', pos: [0, 0, sz], geoms: [{ name: 'g', type: 'box', size: [sx, sy, sz] }] },
  ],
}) as unknown as SceneGraph;

describe('pullAxis orthonormal rotations', () => {
  it('round-trips every cardinal pull direction', () => {
    for (const axis of CARDINAL_PULL_DIRECTIONS) {
      const [rx, ry, rz] = toPullZ(3, -5, 7, axis);
      const [wx, wy, wz] = fromPullZ(rx, ry, rz, axis);
      expect(wx).toBeCloseTo(3, 9);
      expect(wy).toBeCloseTo(-5, 9);
      expect(wz).toBeCloseTo(7, 9);
    }
  });
});

describe('sand & lost-PLA pattern upgrades', () => {
  const stlMaxZ = (stl: Uint8Array) => {
    const view = new DataView(stl.buffer, stl.byteOffset, stl.byteLength);
    const count = view.getUint32(80, true);
    let mx = -Infinity;
    for (let t = 0; t < count; t++) {
      for (let v = 0; v < 3; v++) {
        const z = view.getFloat32(84 + t * 50 + 12 + v * 12 + 8, true);
        if (z > mx) mx = z;
      }
    }
    return mx;
  };

  it('splits a mid-parted sand pattern into capped cope & drag halves flat on Z = 0', () => {
    const bedCapArea = (stl: Uint8Array) => {
      const view = new DataView(stl.buffer, stl.byteOffset, stl.byteLength);
      const count = view.getUint32(80, true);
      let area = 0;
      for (let t = 0; t < count; t++) {
        const o = 84 + t * 50 + 12;
        const x0 = view.getFloat32(o, true), y0 = view.getFloat32(o + 4, true), z0 = view.getFloat32(o + 8, true);
        const x1 = view.getFloat32(o + 12, true), y1 = view.getFloat32(o + 16, true), z1 = view.getFloat32(o + 20, true);
        const x2 = view.getFloat32(o + 24, true), y2 = view.getFloat32(o + 28, true), z2 = view.getFloat32(o + 32, true);
        if (Math.max(Math.abs(z0), Math.abs(z1), Math.abs(z2)) > 0.25) continue;
        const nx = (y1 - y0) * (z2 - z0) - (z1 - z0) * (y2 - y0);
        const ny = (z1 - z0) * (x2 - x0) - (x1 - x0) * (z2 - z0);
        const nz = (x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0);
        const len = Math.hypot(nx, ny, nz);
        if (len > 1e-12 && nz / len < -0.9) area += len / 2;
      }
      return area;
    };
    const r = generateCastPattern(blockScene(0.02, 0.04, 0.015), {
      method: 'sand',
      metalId: 'aluminium',
      partingFromBaseMm: 15,
      splitPattern: true,
    });
    expect(r.success).toBe(true);
    expect(r.summary.splitPattern).toBe(true);
    expect(r.copeStl).toBeDefined();
    expect(r.dragStl).toBeDefined();
    // 40 x 80 mm block = 3200 mm² cross-section (plus sprue/riser caps)
    expect(bedCapArea(r.copeStl!)).toBeGreaterThan(3000);
    expect(bedCapArea(r.dragStl!)).toBeGreaterThan(3000);
    expect(r.warnings.some((w) => w.includes('lifts the gating runners'))).toBe(false);
  });

  it('extends an open riser to the cope top and supports sand pouringCup', () => {
    const blind = generateCastPattern(blockScene(0.012, 0.03, 0.01), {
      method: 'sand',
      metalId: 'aluminium',
      copeDragHeightMm: 120,
      riserDiaMm: 12,
      riserType: 'blind',
    });
    const open = generateCastPattern(blockScene(0.012, 0.03, 0.01), {
      method: 'sand',
      metalId: 'aluminium',
      copeDragHeightMm: 120,
      riserDiaMm: 12,
      riserType: 'open',
      pouringCup: true,
    });
    expect(open.summary.gatingVolumeMm3).toBeGreaterThan(blind.summary.gatingVolumeMm3);
    // Loose pins stand on their stubs in the rig as rammed.
    expect(stlMaxZ(open.rigStl ?? open.patternStl)).toBeCloseTo(open.summary.sprueHeightMm, 0);
  });

  it('supports draftMode add/remove/centre on sand patterns', () => {
    const add = generateCastPattern(blockScene(), { method: 'sand', draftDeg: 3, draftMode: 'add', addGating: false });
    const rem = generateCastPattern(blockScene(), { method: 'sand', draftDeg: 3, draftMode: 'remove', addGating: false });
    const ctr = generateCastPattern(blockScene(), { method: 'sand', draftDeg: 3, draftMode: 'centre', addGating: false });
    expect(add.summary.partVolumeMm3).toBeGreaterThan(ctr.summary.partVolumeMm3);
    expect(ctr.summary.partVolumeMm3).toBeGreaterThan(rem.summary.partVolumeMm3);
  });

  it('clamps and warns when partingFromBaseMm exceeds part height', () => {
    const r = generateCastPattern(blockScene(0.02, 0.02, 0.01), {
      method: 'sand',
      partingFromBaseMm: 50,
    });
    expect(r.summary.partingFromBaseMm).toBeCloseTo(20, 1);
    expect(r.warnings.some((w) => w.includes('exceeds part height'))).toBe(true);
  });

  it('warns on sand-only options passed to lost-PLA and honours includeVents=false', () => {
    const r = generateCastPattern(blockScene(0.02, 0.08, 0.01), {
      method: 'lost-pla',
      riserDiaMm: 12,
      riserAtMm: [10, 0],
      includeVents: false,
    });
    expect(r.summary.ventsMm).toHaveLength(0);
    expect(r.warnings.some((w) => w.includes('Ignored sand-only option'))).toBe(true);
  });

  it('supports pullDirection on sand patterns', () => {
    const zPull = generateCastPattern(blockScene(0.01, 0.02, 0.05), { method: 'sand', pullDirection: '+z', addGating: false });
    const xPull = generateCastPattern(blockScene(0.01, 0.02, 0.05), { method: 'sand', pullDirection: '+x', addGating: false });
    expect(zPull.summary.partSizeMm.z).toBeCloseTo(100, 1);
    expect(xPull.summary.partSizeMm.z).toBeCloseTo(20, 1);
    expect(xPull.summary.pullDirection).toBe('+x');
  });
});

describe('moldOptionsFor validation & US spelling', () => {
  it('accepts US spelling draftMode=center and rejects invalid enums', () => {
    const ok = moldOptionsFor({ draftMode: 'center', partingFromBaseMm: 10, sprueAtMm: [5, 0] });
    expect(ok.error).toBeUndefined();
    expect(ok.options.draftMode).toBe('centre');
    expect(ok.options.partingFromBaseMm).toBe(10);
    expect(ok.options.sprueAtMm).toEqual([5, 0]);

    expect(moldOptionsFor({ moldType: 'bogus' }).error).toBeDefined();
    expect(moldOptionsFor({ pullDirection: '+w' }).error).toBeDefined();
    expect(moldOptionsFor({ draftMode: 'bogus' }).error).toBeDefined();
  });
});

describe('addDraftToBodies partingFromBaseMm & pullDirection', () => {
  it('supports partingFromBaseMm and cardinal pullDirection', () => {
    const scene = blockScene(0.01, 0.02, 0.02);
    const res = addDraftToBodies(scene, ['b1'], 3, 'centre', { partingFromBaseMm: 10, pullDirection: '+x' });
    expect(res.drafted).toHaveLength(1);
    expect(res.partingZ).toBeCloseTo(0, 3);
  });
});

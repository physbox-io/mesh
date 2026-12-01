import { describe, it, expect } from 'vitest';
import {
  DEFAULT_RELIEF_OPTIONS,
  deriveReliefFeeds,
  generateReliefCarveGcode,
} from '../src/utils/reliefCarveExporter';
import type { SceneGraph, SceneGeom } from '../src/types/scene';

function body(geoms: Partial<SceneGeom>[]): SceneGraph {
  return {
    nodes: [
      {
        id: 'b1',
        name: 'part',
        type: 'body',
        pos: [0, 0, 0],
        geoms: geoms.map((g, i) => ({ name: `g${i}`, ...g })) as SceneGeom[],
        joints: [],
        children: [],
      },
    ],
  };
}

function boxMeshMm(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): Partial<SceneGeom> {
  const pts = [
    [x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0],
    [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1],
  ].map(([x, y, z]) => [x / 1000, y / 1000, z / 1000]);
  const faces = [
    0, 2, 1, 0, 3, 2,
    4, 5, 6, 4, 6, 7,
    0, 1, 5, 0, 5, 4,
    2, 3, 7, 2, 7, 6,
    1, 2, 6, 1, 6, 5,
    3, 0, 4, 3, 4, 7,
  ];
  return {
    type: 'mesh',
    size: [1],
    renderVertices: pts.flat(),
    vertices: pts.flatMap(([x, y, z]) => [x, z, -y]),
    faces,
  };
}

/** Count lateral G0 XY moves executed while Z < 0 (in stock coordinates before any post-M6 shift). */
function countSubSurfaceLateralG0(gcode: string, stopAtToolChange = false): number {
  let z = 50;
  let x = 0;
  let y = 0;
  let count = 0;
  for (const raw of gcode.split('\n')) {
    if (stopAtToolChange && /^\s*T2\s+M6\b/.test(raw)) break;
    const line = raw.split(';')[0].trim();
    const m = /^G0?([01])\b/.exec(line);
    if (!m) continue;
    const nx = /X(-?[\d.]+)/.exec(line)?.[1];
    const ny = /Y(-?[\d.]+)/.exec(line)?.[1];
    const nz = /Z(-?[\d.]+)/.exec(line)?.[1];
    const tx = nx !== undefined ? parseFloat(nx) : x;
    const ty = ny !== undefined ? parseFloat(ny) : y;
    const tz = nz !== undefined ? parseFloat(nz) : z;
    if (m[1] === '0' && (Math.abs(tx - x) > 1e-4 || Math.abs(ty - y) > 1e-4) && Math.min(z, tz) < -1e-4) {
      count++;
    }
    x = tx;
    y = ty;
    z = tz;
  }
  return count;
}

describe('Relief dogfooding audit fixes (P0/P1/P2)', () => {
  it('P0: emits zero sub-surface lateral G0 rapids on a recessed stepped plaque', () => {
    const plaque = body([
      boxMeshMm(-45, -30, 0, 45, 30, 6),
      boxMeshMm(-45, -30, 6, 45, -22, 16),
      boxMeshMm(-45, 22, 6, 45, 30, 16),
      boxMeshMm(-45, -22, 6, -37, 22, 16),
      boxMeshMm(37, -22, 6, 45, 22, 16),
      boxMeshMm(-20, -10, 6, 20, 10, 11),
    ]);
    const res = generateReliefCarveGcode(plaque, {
      ...DEFAULT_RELIEF_OPTIONS,
      stockWidthMm: 100,
      stockDepthMm: 70,
      stockThicknessMm: 18,
      verticalScaleMode: 'model',
      backgroundMode: 'skip',
      material: 'hardwood',
      roughingEnabled: true,
      roughingToolDiaMm: 6.35,
      finishingEnabled: true,
      finishingToolDiaMm: 2.0,
      finishingToolType: 'ball_nose',
    });
    expect(res.success, res.error).toBe(true);
    expect(countSubSurfaceLateralG0(res.gcode)).toBe(0);
  });

  it('P0/P1: adaptive cut-through + skip background succeeds with >= 3 holding tabs, and carve background warns tabs cannot be placed', () => {
    // 50 mm diameter, 14 mm tall cylinder on 70 x 70 x 16 mm stock
    const disc = body([{ type: 'cylinder', size: [0.025, 0.007], pos: [0, 0, 0.007] }]);
    const skipRes = generateReliefCarveGcode(disc, {
      ...DEFAULT_RELIEF_OPTIONS,
      stockWidthMm: 70,
      stockDepthMm: 70,
      stockThicknessMm: 16,
      verticalScaleMode: 'model',
      backgroundMode: 'skip',
      cutThroughMm: 0.5,
      holdingTabs: true,
      tabHeightMm: 3,
      tabWidthMm: 6,
      material: 'hardwood',
      roughingEnabled: true,
      roughingStrategy: 'adaptive',
      roughingToolDiaMm: 3.175,
      finishingEnabled: true,
      finishingToolDiaMm: 2.0,
      finishingToolType: 'ball_nose',
    });
    expect(skipRes.success, skipRes.error).toBe(true);
    const tabWarn = skipRes.warnings.find((w) => /Placed (\d+) holding tab/.test(w));
    expect(tabWarn).toBeDefined();
    const tabCount = Number(/Placed (\d+) holding tab/.exec(tabWarn!)![1]);
    expect(tabCount).toBeGreaterThanOrEqual(3);

    const carveRes = generateReliefCarveGcode(disc, {
      ...DEFAULT_RELIEF_OPTIONS,
      stockWidthMm: 70,
      stockDepthMm: 70,
      stockThicknessMm: 16,
      verticalScaleMode: 'model',
      backgroundMode: 'carve',
      cutThroughMm: 0.5,
      holdingTabs: true,
      tabHeightMm: 3,
      tabWidthMm: 6,
      material: 'hardwood',
      roughingEnabled: true,
      roughingStrategy: 'adaptive',
      roughingToolDiaMm: 3.175,
      finishingEnabled: true,
      finishingToolDiaMm: 2.0,
      finishingToolType: 'ball_nose',
    });
    expect(carveRes.success, carveRes.error).toBe(true);
    expect(carveRes.warnings.join('\n')).toMatch(/Holding tabs cannot be placed when Background is set to Carve/i);
  });

  it('P0/P1: model + background_mode=carve preserves base tier height and warns/annotates shifted OP 2 Z-origin', () => {
    const medallion = body([
      boxMeshMm(-40, -40, 0, 40, 40, 1.5),
      boxMeshMm(-25, -25, 1.5, 25, 25, 4.5),
      boxMeshMm(-10, -10, 4.5, 10, 10, 7.0),
    ]);
    const res = generateReliefCarveGcode(medallion, {
      ...DEFAULT_RELIEF_OPTIONS,
      stockWidthMm: 100,
      stockDepthMm: 100,
      stockThicknessMm: 18,
      verticalScaleMode: 'model',
      backgroundMode: 'carve',
      material: 'hardwood',
      roughingEnabled: true,
      roughingToolDiaMm: 6.35,
      finishingEnabled: true,
      finishingToolDiaMm: 3.175,
      finishingToolType: 'ball_nose',
    });
    expect(res.success, res.error).toBe(true);
    // Full 7.0 mm height preserved (not truncated to 5.5 mm by tier1 top face)
    expect(res.reliefDepthMm).toBeCloseTo(7.0, 1);
    if (res.finishingZOffsetMm && Math.abs(res.finishingZOffsetMm) >= 5e-4) {
      expect(res.gcode).toMatch(/T2 M6 ; .*on the roughed surface here/);
      expect(res.warnings.join('\n')).toMatch(/OP 2 Z coordinates are shifted/);
    }
  });

  it('P1: aluminium ribbed relief does not explode in rest-layering or dive into slots on links', () => {
    const ribbed = body([
      boxMeshMm(-20, -15, 0, 20, 15, 2),
      boxMeshMm(-12, -12, 2, -10.5, 12, 10),
      boxMeshMm(-8, -12, 2, -6.5, 12, 10),
      boxMeshMm(-4, -12, 2, -2.5, 12, 10),
    ]);
    const res = generateReliefCarveGcode(ribbed, {
      ...DEFAULT_RELIEF_OPTIONS,
      stockWidthMm: 50,
      stockDepthMm: 40,
      stockThicknessMm: 14,
      verticalScaleMode: 'model',
      backgroundMode: 'skip',
      material: 'aluminium',
      roughingEnabled: true,
      roughingToolDiaMm: 3.175,
      finishingEnabled: true,
      finishingToolDiaMm: 2.0,
      finishingToolType: 'ball_nose',
      finishingStrategy: 'hybrid',
    });
    expect(res.success, res.error).toBe(true);
    // Should not explode to multi-hour / 100k-line rest-layering
    expect(res.estimatedTimeSeconds).toBeLessThan(3600);
    expect(res.gcode.split('\n').length).toBeLessThan(35_000);
    expect(countSubSurfaceLateralG0(res.gcode)).toBe(0);
  });

  it('P1/P2: V-bit default stepover avoids excessive cusp height', () => {
    const v60 = deriveReliefFeeds({
      material: 'hardwood',
      finishingToolDiaMm: 6,
      finishingToolType: 'v_bit',
      finishingVBitAngleDeg: 60,
      finishingFlutes: 2,
      roughingToolDiaMm: 6.35,
      roughingFlutes: 2,
      carveDepthMm: 8,
    });
    const stepoverMm = (6 * v60.finishingStepoverPercent) / 100;
    const cuspMm = stepoverMm / 2 / Math.tan((30 * Math.PI) / 180);
    expect(cuspMm).toBeLessThanOrEqual(0.3);
  });
});

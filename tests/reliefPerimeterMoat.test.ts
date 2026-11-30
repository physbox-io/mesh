import { describe, it, expect } from 'vitest';
import {
  DEFAULT_RELIEF_OPTIONS,
  generateReliefCarveGcode,
} from '../src/utils/reliefCarveExporter';
import type { SceneGraph, SceneGeom } from '../src/types/scene';

/**
 * 100 x 80 x 24 mm relief plaque with a 10.5 mm deep recessed field, a 10 mm
 * raised outer frame at Z0, and a central sculpted boss rising 6 mm above the
 * recessed floor.
 */
function framedPlaqueScene(): SceneGraph {
  // Scene coords are metres; top of plaque is at z = 0.024, bottom at z = 0.
  // Base slab: 100 x 80 x 13.5 mm (top at z = 0.0135 -> -10.5 mm below top face).
  // Outer frame walls: 10 mm wide, rising from 0.0135 to 0.024 (top at Z = 0).
  const geoms: SceneGeom[] = [
    { name: 'base', type: 'box', size: [0.05, 0.04, 0.00675], pos: [0, 0, 0.00675] },
    { name: 'frame_left', type: 'box', size: [0.005, 0.04, 0.00525], pos: [-0.045, 0, 0.01875] },
    { name: 'frame_right', type: 'box', size: [0.005, 0.04, 0.00525], pos: [0.045, 0, 0.01875] },
    { name: 'frame_bottom', type: 'box', size: [0.04, 0.005, 0.00525], pos: [0, -0.035, 0.01875] },
    { name: 'frame_top', type: 'box', size: [0.04, 0.005, 0.00525], pos: [0, 0.035, 0.01875] },
    { name: 'boss', type: 'box', size: [0.015, 0.01, 0.003], pos: [0, 0, 0.0165] },
  ];
  return {
    nodes: [{ id: 'plaque', name: 'plaque', type: 'body', pos: [0, 0, 0], geoms, joints: [], children: [] }],
  };
}

/**
 * 100 x 80 x 24 mm plaque whose outer rim is stepped down 4 mm below the top
 * face, with a 10.5 mm deep recessed inner field.
 */
function steppedRimPlaqueScene(): SceneGraph {
  const geoms: SceneGeom[] = [
    // Outer 100 x 80 rim top at z = 0.020 (-4 mm below top face)
    { name: 'outer_rim', type: 'box', size: [0.05, 0.04, 0.01], pos: [0, 0, 0.01] },
    // Inner raised border 80 x 60 top at z = 0.024 (Z = 0)
    { name: 'inner_left', type: 'box', size: [0.005, 0.03, 0.002], pos: [-0.035, 0, 0.022] },
    { name: 'inner_right', type: 'box', size: [0.005, 0.03, 0.002], pos: [0.035, 0, 0.022] },
    { name: 'inner_bot', type: 'box', size: [0.03, 0.005, 0.002], pos: [0, -0.025, 0.022] },
    { name: 'inner_top', type: 'box', size: [0.03, 0.005, 0.002], pos: [0, 0.025, 0.022] },
  ];
  return {
    nodes: [{ id: 'stepped', name: 'stepped', type: 'body', pos: [0, 0, 0], geoms, joints: [], children: [] }],
  };
}

function analyzeGcodeSection(section: string) {
  let minZ = Infinity;
  let minDeepX = Infinity;
  let maxDeepX = -Infinity;
  let g1Lines = 0;
  let curX = 0;
  let curZ = 5;
  for (const line of section.split('\n')) {
    if (!line.startsWith('G1')) continue;
    g1Lines++;
    const mx = /X([-\d.]+)/.exec(line);
    const mz = /Z([-\d.]+)/.exec(line);
    if (mx) curX = parseFloat(mx[1]);
    if (mz) curZ = parseFloat(mz[1]);
    if (curZ < minZ) minZ = curZ;
    if (curZ <= -24) {
      if (curX < minDeepX) minDeepX = curX;
      if (curX > maxDeepX) maxDeepX = curX;
    }
  }
  return { minZ, minDeepX, maxDeepX, g1Lines };
}

describe('relief perimeter cut-through moat with roughing + finishing', () => {
  it('cuts the full-depth perimeter moat in OP 1 (6.35 mm flat) and keeps OP 2 (3.175 mm ball-nose) above relief depth', () => {
    const res = generateReliefCarveGcode(framedPlaqueScene(), {
      ...DEFAULT_RELIEF_OPTIONS,
      stockWidthMm: 140,
      stockDepthMm: 120,
      stockThicknessMm: 24,
      verticalScaleMode: 'model',
      backgroundMode: 'skip',
      material: 'hardwood',
      cutThroughMm: 0.5,
      holdingTabs: true,
      tabHeightMm: 3,
      tabWidthMm: 8,
      roughingEnabled: true,
      roughingToolDiaMm: 6.35,
      roughingAllowanceMm: 0.5,
      roughingStepdownMm: 4,
      finishingEnabled: true,
      finishingToolDiaMm: 3.175,
      finishingToolType: 'ball_nose',
      finishingStepoverPercent: 25,
    });

    expect(res.success, res.error).toBe(true);
    const warned = res.warnings.join('\n');
    expect(warned).toMatch(/Cuts through 24 mm stock and 0\.5 mm into the spoilboard/);
    expect(warned).toMatch(/Placed \d+ holding tab/);
    // OP 2 never descends to 24.5 mm, so no 7.7xD stickout warning for the 3.175 mm ball-nose
    expect(warned).not.toMatch(/7\.7×D stickout on the 3\.175 mm finishing bit/);

    const splitIdx = res.gcode.indexOf('; --- OP 2: finishing pass');
    expect(splitIdx).toBeGreaterThan(0);
    const op1 = analyzeGcodeSection(res.gcode.slice(0, splitIdx));
    const op2 = analyzeGcodeSection(res.gcode.slice(splitIdx));

    // OP 1 must cut the perimeter moat all the way through to -24.5 mm (outside X in [20, 120])
    expect(op1.minZ).toBeCloseTo(-24.5, 1);
    expect(op1.minDeepX).toBeLessThan(19);
    expect(op1.maxDeepX).toBeGreaterThan(121);

    // OP 2 must finish the 10.5 mm recessed relief field without plunging into the -24.5 mm moat
    expect(op2.minZ).toBeLessThanOrEqual(-10.0);
    expect(op2.minZ).toBeGreaterThanOrEqual(-10.6);
  }, 60_000);

  it('finishes a stepped outer rim in OP 2 down to rim depth without plunging to full stock cut-through', () => {
    const res = generateReliefCarveGcode(steppedRimPlaqueScene(), {
      ...DEFAULT_RELIEF_OPTIONS,
      stockWidthMm: 140,
      stockDepthMm: 120,
      stockThicknessMm: 24,
      verticalScaleMode: 'model',
      backgroundMode: 'skip',
      material: 'hardwood',
      cutThroughMm: 0.5,
      holdingTabs: true,
      tabHeightMm: 3,
      tabWidthMm: 8,
      roughingEnabled: true,
      roughingToolDiaMm: 6.35,
      roughingAllowanceMm: 0.5,
      roughingStepdownMm: 4,
      finishingEnabled: true,
      finishingToolDiaMm: 3.175,
      finishingToolType: 'ball_nose',
      finishingStepoverPercent: 30,
    });

    expect(res.success, res.error).toBe(true);
    const splitIdx = res.gcode.indexOf('; --- OP 2: finishing pass');
    expect(splitIdx).toBeGreaterThan(0);
    const op1 = analyzeGcodeSection(res.gcode.slice(0, splitIdx));
    const op2 = analyzeGcodeSection(res.gcode.slice(splitIdx));

    // OP 1 cuts all the way through the 24 mm stock + 0.5 mm spoilboard
    expect(op1.minZ).toBeCloseTo(-24.5, 1);
    // OP 2 finishes down to the 4 mm stepped rim and stops well above -24.5 mm
    expect(op2.minZ).toBeLessThanOrEqual(-3.8);
    expect(op2.minZ).toBeGreaterThanOrEqual(-4.2);
  }, 60_000);

  it('still cuts the full perimeter moat in single-op mode when roughing is disabled', () => {
    const res = generateReliefCarveGcode(steppedRimPlaqueScene(), {
      ...DEFAULT_RELIEF_OPTIONS,
      stockWidthMm: 140,
      stockDepthMm: 120,
      stockThicknessMm: 10,
      verticalScaleMode: 'model',
      backgroundMode: 'skip',
      material: 'hardwood',
      cutThroughMm: 0.5,
      holdingTabs: true,
      tabHeightMm: 2,
      tabWidthMm: 8,
      roughingEnabled: false,
      finishingEnabled: true,
      finishingToolDiaMm: 3.175,
      finishingToolType: 'ball_nose',
      finishingStepoverPercent: 50,
      finishingStepdownMm: 3,
    });

    expect(res.success, res.error).toBe(true);
    const op = analyzeGcodeSection(res.gcode);
    expect(op.minZ).toBeCloseTo(-10.5, 1);
    expect(res.warnings.join('\n')).toMatch(/Placed \d+ holding tab/);
  }, 60_000);
});

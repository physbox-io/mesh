import { describe, it, expect, vi } from 'vitest';
import { stockFor, generateSolidMachining, deriveSolidOptions, DEFAULT_SOLID_OPTIONS } from '../src/utils/solidMachiningExporter';
import { generateReliefCarveGcode, DEFAULT_RELIEF_OPTIONS } from '../src/utils/reliefCarveExporter';
import { warnAboutTooling } from '../src/utils/surfaceToolingWarnings';
import { generateWindowGcode } from '../src/utils/timberCutList';
import { analyseDfm } from '../src/utils/dfm';
import type { SceneGraph, SceneGeom } from '../src/types/scene';

vi.mock('../src/utils/apiClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/utils/apiClient')>()),
  postMachineTelemetry: vi.fn().mockResolvedValue([]),
  fetchMachineDevices: vi.fn().mockResolvedValue([]),
  getStoredAuthToken: vi.fn().mockReturnValue(null),
}));

const { createMeshMachineHandlers } = await import('../src/utils/machineMcp');

function steppedScene(): SceneGraph {
  const base: SceneGeom = {
    name: 'base',
    type: 'box',
    size: [0.03, 0.02, 0.004],
    pos: [0, 0, 0.004],
  };
  const boss: SceneGeom = {
    name: 'boss',
    type: 'box',
    size: [0.015, 0.01, 0.003],
    pos: [0, 0, 0.011],
  };
  return {
    nodes: [{ id: 'part', name: 'part', type: 'body', pos: [0, 0, 0], geoms: [base, boss], joints: [], children: [] }],
  };
}

describe('gcode & machine control dogfooding fixes', () => {
  it('stockFor never plans a block larger than the bench board when a flush face triggers plan trim', () => {
    // 80 x 50 x 25 mm part in 120 x 80 x 30 mm bench stock with +x flush face:
    // Full clamping frame wants 99.5 x 89 mm, which exceeds the 80 mm board depth.
    const res = stockFor(80, 50, 25, {
      ...DEFAULT_SOLID_OPTIONS,
      sides: 1,
      roughingToolDiaMm: 3,
      finishingToolDiaMm: 3,
      flushFaces: ['+x'],
      board: { widthMm: 120, depthMm: 80, thicknessMm: 30 },
    });
    expect(res.tooSmall).toBeNull();
    expect(res.stockW).toBeLessThanOrEqual(120);
    expect(res.stockD).toBeLessThanOrEqual(80);
    expect(res.stockD).toBe(80);
    // +x face remains flush against the stock edge
    expect(res.partCx + 40).toBeCloseTo(res.stockW, 3);
    expect(res.prep).toContain('x 80 mm');
    expect(res.prep).not.toContain('89');
  });

  it('emits G17 in relief G-code preamble and suppresses background warning on cutThrough or explicit skip', () => {
    const scene = steppedScene();
    const skipRes = generateReliefCarveGcode(scene, {
      ...DEFAULT_RELIEF_OPTIONS,
      stockWidthMm: 100,
      stockDepthMm: 80,
      stockThicknessMm: 20,
      verticalScaleMode: 'model',
      backgroundMode: 'skip',
      roughingEnabled: false,
      finishingStepoverMm: 2,
    });
    expect(skipRes.success).toBe(true);
    expect(skipRes.gcode).toContain('G17 ; XY plane');
    expect(skipRes.warnings.some((w) => w.includes('Set Background to Carve'))).toBe(false);

    const cutRes = generateReliefCarveGcode(scene, {
      ...DEFAULT_RELIEF_OPTIONS,
      stockWidthMm: 100,
      stockDepthMm: 80,
      stockThicknessMm: 20,
      verticalScaleMode: 'model',
      backgroundMode: 'auto',
      cutThroughMm: 0.5,
      roughingEnabled: false,
      finishingStepoverMm: 2,
    });
    expect(cutRes.success).toBe(true);
    expect(cutRes.warnings.some((w) => w.includes('Set Background to Carve'))).toBe(false);
  });

  it('omits "or rough first" from V-bit cone warning when roughing is already enabled', () => {
    const warningsEnabled: string[] = [];
    warnAboutTooling(
      {
        ...DEFAULT_RELIEF_OPTIONS,
        roughingEnabled: true,
        finishingEnabled: true,
        finishingToolDiaMm: 3,
        finishingToolType: 'v_bit',
        finishingVBitAngleDeg: 60,
      },
      12,
      'relief',
      warningsEnabled
    );
    const vbitWarn = warningsEnabled.find((w) => w.includes('V-bit cone height'));
    expect(vbitWarn).toBeDefined();
    expect(vbitWarn).not.toContain('rough first');

    const warningsDisabled: string[] = [];
    warnAboutTooling(
      {
        ...DEFAULT_RELIEF_OPTIONS,
        roughingEnabled: false,
        finishingEnabled: true,
        finishingToolDiaMm: 3,
        finishingToolType: 'v_bit',
        finishingVBitAngleDeg: 60,
      },
      12,
      'relief',
      warningsDisabled
    );
    expect(warningsDisabled.find((w) => w.includes('V-bit cone height'))).toContain('rough first');
  });

  it('emits G0 Z1 clearance before ramping into timber mortises', () => {
    const { gcode } = generateWindowGcode({
      setupId: 'leg_1_F1_W1',
      partId: 'leg_1',
      faceUpLabel: 'Face F1',
      fenceFaceLabel: 'Face F2',
      indexOffsetFromTopMm: 0,
      cutterDiaMm: 6.35,
      spindleRpm: 11500,
      feedRate: 2800,
      plungeRate: 930,
      stepdownMm: 2,
      cornerFit: 'round_tenon',
      mortises: [
        {
          id: 'm1',
          centerXMm: 18,
          centerYMm: 27.5,
          thicknessXMm: 8.15,
          widthYMm: 45.15,
          depthMm: 10,
        },
      ],
      zClips: [],
    });
    const lines = gcode.split('\n');
    const xyIdx = lines.findIndex((l) => l.startsWith('G0 X18'));
    expect(xyIdx).toBeGreaterThan(-1);
    expect(lines[xyIdx + 1]).toBe('G0 Z1');
  });

  it('enforces machineMcp status needsZZero, unauthenticated list_devices note, connect/jog/bounds validation', async () => {
    const h = createMeshMachineHandlers();
    const status = (await h.MACHINE_STATUS({})) as Record<string, unknown>;
    expect(typeof status.needsZZero).toBe('boolean');

    const devices = (await h.MACHINE_LIST_DEVICES({})) as { ok: boolean; devices: unknown[]; note?: string };
    expect(devices.ok).toBe(true);
    expect(devices.devices).toEqual([]);
    expect(devices.note).toMatch(/not signed in/i);

    await expect(h.MACHINE_CONNECT({ transport: 'bluetooth' })).rejects.toThrow(/transport must be 'usb' or 'wifi'/i);
    await expect(h.MACHINE_CONNECT({ transport: 'wifi' })).rejects.toThrow(/requires a non-empty deviceId/i);
    await expect(h.MACHINE_JOG({ x: 10, feedRate: 0 })).rejects.toThrow(/feedRate/);
    await expect(h.MACHINE_JOG({ x: 10, feedRate: -50 })).rejects.toThrow(/feedRate/);
    await expect(h.MACHINE_FRAME_JOB({ bounds: { minX: 50, minY: 0, maxX: 10, maxY: 40 } })).rejects.toThrow(
      /minX < maxX/
    );
  });

  it('cuts a perimeter moat past the model bounding box when cutThroughMm > 0 even if modelH < stockThicknessMm - 1', () => {
    // 60 x 40 x 14 mm stepped part in 100 x 80 x 20 mm stock (14 < 20 - 1 = 19)
    // with cutThroughMm = 0.5: cutter must clear past X=20..80, Y=20..60 to free the outline.
    const scene = steppedScene();
    const res = generateReliefCarveGcode(scene, {
      ...DEFAULT_RELIEF_OPTIONS,
      stockWidthMm: 100,
      stockDepthMm: 80,
      stockThicknessMm: 20,
      verticalScaleMode: 'model',
      backgroundMode: 'skip',
      cutThroughMm: 0.5,
      holdingTabs: true,
      tabHeightMm: 3,
      tabWidthMm: 8,
      roughingEnabled: false,
      finishingToolDiaMm: 3,
      finishingStepoverMm: 1.5,
    });
    expect(res.success).toBe(true);
    // Find minimum and maximum X of deep through-cuts (Z <= -20)
    let minDeepX = Infinity;
    let maxDeepX = -Infinity;
    let curX = 0;
    let curZ = 5;
    for (const line of res.gcode.split('\n')) {
      if (!line.startsWith('G1')) continue;
      const mx = /X([-\d.]+)/.exec(line);
      const mz = /Z([-\d.]+)/.exec(line);
      if (mx) curX = parseFloat(mx[1]);
      if (mz) curZ = parseFloat(mz[1]);
      if (curZ <= -20) {
        if (curX < minDeepX) minDeepX = curX;
        if (curX > maxDeepX) maxDeepX = curX;
      }
    }
    // Model X spans [20, 80]; perimeter moat must extend outside both edges!
    expect(minDeepX).toBeLessThan(19);
    expect(maxDeepX).toBeGreaterThan(81);
  });

  it('labels multi-setup +z G-code header with Setup N of M instead of "one side"', () => {
    const scene = steppedScene();
    const opts = deriveSolidOptions(scene, {
      sides: 1,
      roughingEnabled: false,
      finishingStepoverMm: 2,
      setupHeaderLabel: 'Setup 2 of 2 — TOP UP',
    });
    const res = generateSolidMachining(scene, opts);
    expect(res.success).toBe(true);
    expect(res.sides[0].gcode).toContain('; Solid part machining — Setup 2 of 2 — TOP UP');
    expect(res.sides[0].gcode).not.toContain('; Solid part machining — one side');
  });

  it('flags small-volume (>= 50 mm3) side-reachable CNC undercuts in analyseDfm', () => {
    // 80 x 50 x 25 mm block with an internal horizontal slot (overhung roof) of ~600 mm^3 (~0.6% of volume)
    // Built as a solid base + upper bridge leaving an open-sided horizontal pocket on +X.
    const geoms: SceneGeom[] = [
      { name: 'left_body', type: 'box', size: [0.034, 0.025, 0.0125], pos: [-0.006, 0, 0.0125] },
      { name: 'right_bot', type: 'box', size: [0.006, 0.005, 0.004], pos: [0.034, 0, 0.004] },
      { name: 'right_top', type: 'box', size: [0.006, 0.005, 0.004], pos: [0.034, 0, 0.021] },
      { name: 'right_back', type: 'box', size: [0.006, 0.01, 0.0125], pos: [0.034, 0.015, 0.0125] },
      { name: 'right_front', type: 'box', size: [0.006, 0.01, 0.0125], pos: [0.034, -0.015, 0.0125] },
    ];
    const scene: SceneGraph = {
      nodes: [{ id: 'block', name: 'block', type: 'body', pos: [0, 0, 0], geoms, joints: [], children: [] }],
    };
    const report = analyseDfm(scene, 'cnc', {
      stock: { widthMm: 120, depthMm: 80, thicknessMm: 30 },
    });
    const undercut = report.findings.find((f) => f.id === 'cnc_undercut');
    expect(undercut).toBeDefined();
    expect(undercut!.detail).toMatch(/\+X|right/i);
  });
});

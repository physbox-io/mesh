import { describe, it, expect } from 'vitest';
import { ToolpathWriter } from '../src/utils/toolpathWriter';
import { DEFAULT_RELIEF_OPTIONS } from '../src/utils/reliefOptions';
import { FLAT_PROFILE } from '../src/utils/stockModel';
import { generateSolidMachining } from '../src/utils/solidMachiningExporter';
import type { SceneGraph } from '../src/types/scene';

describe('CNC Dogfood Audit #2 — P0/P1 Machining Fixes', () => {
  it('never issues a G0 vertical approach below head.z even when stock was cleared deeper', () => {
    const opts = { ...DEFAULT_RELIEF_OPTIONS, safeZ: 5, roughingToolDiaMm: 6, finishingToolDiaMm: 3 };
    const bounds = { minX: 0, maxX: 40, minY: 0, maxY: 40 };
    const w = new ToolpathWriter(opts, bounds);
    w.cutter = { radius: 1.5, profile: FLAT_PROFILE };

    // Simulate an earlier deeper pocket/through-hole at (20, 20) down to Z=-16
    w.stock.cut(20, 20, 0, 20, 20, -16, 4, FLAT_PROFILE);
    w.rapidTo(0, 0, 5);

    // Next pass starts on a counterbore shoulder at Z=-7.0
    w.leadIn(
      [
        { x: 20, y: 20, z: -7.0 },
        { x: 28, y: 20, z: -7.0 },
      ],
      -16,
      110,
      400
    );

    const g0ZMoves = w.gcode
      .filter((line) => /^G0\b/.test(line) && /\bZ-?\d/.test(line))
      .map((line) => parseFloat(line.match(/\bZ(-?\d+(?:\.\d+)?)/)![1]));

    expect(g0ZMoves.length).toBeGreaterThan(0);
    for (const z of g0ZMoves) {
      expect(z).toBeGreaterThanOrEqual(-7.0 + 0.5 - 1e-6);
    }
  });

  it('uses cutting feedrate on flat segments of a ramp leg instead of plunge rate', () => {
    const opts = {
      ...DEFAULT_RELIEF_OPTIONS,
      safeZ: 5,
      leadInAngleDeg: 10,
      finishingPlungeRate: 500,
      finishingFeedrate: 2000,
    };
    const bounds = { minX: 0, maxX: 60, minY: 0, maxY: 60 };
    const w = new ToolpathWriter(opts, bounds);
    w.cutter = { radius: 1.5, profile: FLAT_PROFILE };
    w.rapidTo(0, 0, 5);

    // Path drops slightly (-0.5 mm) at start then runs flat for 30 mm
    w.leadIn(
      [
        { x: 10, y: 10, z: -0.5 },
        { x: 13, y: 10, z: -0.5 },
        { x: 25, y: 10, z: -0.5 },
        { x: 40, y: 10, z: -0.5 },
      ],
      0,
      500,
      2000
    );

    // Once Z reaches -0.5 and stays flat, subsequent flat segments should not crawl at F500
    let curF = 0;
    let curZ = 5;
    let flatAtPlunge = 0;
    for (const line of w.gcode) {
      const fMatch = line.match(/\bF(\d+(?:\.\d+)?)/);
      if (fMatch) curF = parseFloat(fMatch[1]);
      const zMatch = line.match(/\bZ(-?\d+(?:\.\d+)?)/);
      const nextZ = zMatch ? parseFloat(zMatch[1]) : curZ;
      if (/^G1\b/.test(line) && /\bX/.test(line) && Math.abs(nextZ - curZ) < 1e-6) {
        if (Math.abs(curF - 500) < 1) flatAtPlunge++;
      }
      curZ = nextZ;
    }
    expect(flatAtPlunge).toBe(0);
  });

  it('warns when solid machining cut depth exceeds explicit toolStickoutMm and deduplicates datum notch headers', () => {
    const scene: SceneGraph = {
      nodes: [
        {
          id: 'box1',
          name: 'Block',
          type: 'body',
          pos: [0, 0, 0],
          geoms: [
            {
              name: 'g0',
              type: 'box',
              size: [0.015, 0.015, 0.01],
              pos: [0, 0, 0.01],
            },
          ],
          joints: [],
          children: [],
        },
      ],
    };

    const res = generateSolidMachining(scene, {
      sides: 2,
      toolStickoutMm: 8,
      roughingToolDiaMm: 4,
      finishingToolDiaMm: 2,
      material: 'aluminium',
      setupHeaderLabel: 'Setup 1 of 3 — TOP UP',
      setupHeaderLabelB: 'Setup 3 of 3 — BOTTOM UP',
      setupHasTurnedFaces: true,
      setupUsesDatumNotchB: true,
      datumNotches: [
        { x0: 0, x1: 8, y0: 0, y1: 8, depthMm: 8 },
        { x0: 0, x1: 8, y0: 0, y1: 8, depthMm: 8 },
      ],
    });

    expect(res.success).toBe(true);
    expect(res.warnings.some((w) => /exceeds tool stickout/i.test(w))).toBe(true);

    const sideA = res.sides.find((s) => s.side === 'A')!.gcode;
    const sideB = res.sides.find((s) => s.side === 'B')!.gcode;
    const notchLines = sideA.split('\n').filter((l) => l.startsWith('; Datum notch :'));
    expect(notchLines.length).toBe(1);
    expect(sideA).toContain('Setup 1 of 3 — TOP UP');
    expect(sideA).not.toContain('and run side B');
    expect(sideB).toContain('Setup 3 of 3 — BOTTOM UP');
    expect(sideB).not.toContain('SIDE B of 2');
    expect(sideB).not.toContain('Do not re-zero X or Y');
    expect(sideB).toContain('re-zero X and Y on the datum notch walls');
  });

  it('passes extended solid options through carveOptions and frames relief stock in jobBounds', async () => {
    const { carveOptions, jobBounds, setCurrentScene } = await import('../src/utils/machineMcp');
    const { useStore } = await import('../src/store/useStore');

    useStore.setState({
      stock: { widthMm: 140, depthMm: 110, thicknessMm: 18 },
    });
    setCurrentScene(
      {
        nodes: [
          {
            id: 'p1',
            name: 'Part',
            type: 'body',
            pos: [0, 0, 0],
            geoms: [{ name: 'g0', type: 'box', size: [0.02, 0.02, 0.008], pos: [0, 0, 0.008] }],
            joints: [],
            children: [],
          },
        ],
      },
      { widthMm: 140, depthMm: 110, thicknessMm: 18 }
    );

    const { options } = carveOptions({
      roughingToolDiaMm: 6,
      finishingToolDiaMm: 2,
      finishingFluteLengthMm: 8,
      finishingShankDiaMm: 3.175,
      toolBodyClearance: true,
      registrationPins: false,
      tabCount: 6,
      autoOrient: true,
    });
    expect(options.finishingFluteLengthMm).toBe(8);
    expect(options.finishingShankDiaMm).toBe(3.175);
    expect(options.toolBodyClearance).toBe(true);
    expect(options.registrationPins).toBe(false);
    expect(options.tabCount).toBe(6);

    const reliefBounds = await jobBounds({ mode: 'relief' });
    expect(reliefBounds).toEqual({ minX: 0, minY: 0, maxX: 140, maxY: 110 });
  });
});

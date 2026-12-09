import { describe, expect, it, vi } from 'vitest';
import type { SceneNode } from '../src/types/scene';
import {
  DIRECTIVITY_MAX_HZ,
  SPEED_OF_SOUND_AIR_MPS,
  computeEarlyReflection,
  computeSourceDirectivity,
  inferSceneFloorZ,
  inferSourceDirectivityProfile,
  threeWorldToMuJoCoWorld,
  type SourceDirectivityProfile,
} from '../src/utils/acoustics/roomDirectivity';
import {
  DEFAULT_SPATIAL_PARAMS,
  createSpatialSend,
  createSpatialStage,
  resolveSpatialAcousticParams,
} from '../src/utils/spatialAcoustics';

// ---------------------------------------------------------------------------
// Minimal deterministic WebAudio mock for spatial send/stage verification
// ---------------------------------------------------------------------------

interface MockParam {
  value: number;
  setValueAtTime: ReturnType<typeof vi.fn>;
  setTargetAtTime: ReturnType<typeof vi.fn>;
  cancelScheduledValues: ReturnType<typeof vi.fn>;
}

function makeMockParam(initial = 0): MockParam {
  const p: MockParam = {
    value: initial,
    setValueAtTime: vi.fn((v: number) => {
      if (!Number.isFinite(v)) throw new TypeError(`Non-finite AudioParam value: ${v}`);
      p.value = v;
    }),
    setTargetAtTime: vi.fn((v: number) => {
      if (!Number.isFinite(v)) throw new TypeError(`Non-finite AudioParam target: ${v}`);
      p.value = v;
    }),
    cancelScheduledValues: vi.fn(),
  };
  return p;
}

class MockNode {
  kind: string;
  connectedTo = new Set<unknown>();
  disconnectCalls = 0;

  constructor(kind: string) {
    this.kind = kind;
  }

  connect(dest: unknown): unknown {
    this.connectedTo.add(dest);
    return dest;
  }

  disconnect(dest?: unknown): void {
    this.disconnectCalls++;
    if (dest !== undefined) {
      this.connectedTo.delete(dest);
    } else {
      this.connectedTo.clear();
    }
  }
}

function createMockAudioCtx(opts?: { sampleRate?: number; withDelay?: boolean }) {
  const sampleRate = opts?.sampleRate ?? 48000;
  const withDelay = opts?.withDelay !== false;
  const destination = new MockNode('destination');
  const gains: (MockNode & { gain: MockParam })[] = [];
  const biquads: (MockNode & { type: string; frequency: MockParam; Q: MockParam })[] = [];
  const panners: (MockNode & { pan: MockParam })[] = [];
  const delays: (MockNode & { delayTime: MockParam; maxDelayTime: number })[] = [];

  const raw: Record<string, unknown> = {
    sampleRate,
    currentTime: 0.25,
    destination,
    createGain: vi.fn(() => {
      const g = Object.assign(new MockNode('gain'), { gain: makeMockParam(1) });
      gains.push(g);
      return g;
    }),
    createBiquadFilter: vi.fn(() => {
      const b = Object.assign(new MockNode('biquad'), {
        type: 'lowpass',
        frequency: makeMockParam(18000),
        Q: makeMockParam(0.55),
      });
      biquads.push(b);
      return b;
    }),
    createStereoPanner: vi.fn(() => {
      const p = Object.assign(new MockNode('panner'), { pan: makeMockParam(0) });
      panners.push(p);
      return p;
    }),
    createChannelSplitter: vi.fn(() => new MockNode('splitter')),
    createChannelMerger: vi.fn(() => new MockNode('merger')),
  };

  if (withDelay) {
    raw.createDelay = vi.fn((maxDelayTime = 1) => {
      const d = Object.assign(new MockNode('delay'), {
        delayTime: makeMockParam(0),
        maxDelayTime,
      });
      delays.push(d);
      return d;
    });
  }

  return {
    ctx: raw as unknown as AudioContext,
    destination,
    gains,
    biquads,
    panners,
    delays,
  };
}

/** Builds a Three.js column-major camera `matrixWorld` positioned at MuJoCo Z-up `[mx, my, mz]`. */
function makeCameraAtMuJoCoPos(mx: number, my: number, mz: number) {
  // MuJoCo (mx, my, mz) -> Three.js (mx, mz, -my)
  return {
    matrixWorld: {
      elements: [
        1, 0, 0, 0,
        0, 1, 0, 0,
        0, 0, 1, 0,
        mx, mz, -my, 1,
      ],
    },
  };
}

describe('Scene-Aware Early Reflections & Frequency-Dependent Source Directivity (Item 6)', () => {
  it('computes physical floor image-source reflection delay and gain for near-floor, elevated, and far sources', () => {
    const camPos: [number, number, number] = [0, -1.0, 1.0];

    // 1. Source near floor (z = 0.05 m)
    const nearFloorPos: [number, number, number] = [0, 0, 0.05];
    const nearEr = computeEarlyReflection(nearFloorPos, camPos, { floorZ: 0, surface: 'wood' });
    const dDirectNear = Math.hypot(0, -1.0, 0.95);
    const dImgNear = Math.hypot(0, -1.0, 1.05);
    const expectedNearDelay = (dImgNear - dDirectNear) / SPEED_OF_SOUND_AIR_MPS;

    expect(nearEr.surface).toBe('floor');
    expect(nearEr.earlyDelaySec).toBeCloseTo(expectedNearDelay, 5);
    expect(nearEr.earlyGain).toBeGreaterThan(0.45);
    expect(nearEr.earlyLowpassHz).toBeGreaterThan(2000);
    expect(nearEr.earlyLowpassHz).toBeLessThan(7000);

    // 2. Elevated source (z = 1.0 m): much longer path difference and lower relative reflection gain
    const elevatedPos: [number, number, number] = [0, 0, 1.0];
    const elevEr = computeEarlyReflection(elevatedPos, camPos, { floorZ: 0, surface: 'wood' });
    const dDirectElev = 1.0;
    const dImgElev = Math.hypot(0, -1.0, 2.0);
    const expectedElevDelay = (dImgElev - dDirectElev) / SPEED_OF_SOUND_AIR_MPS;

    expect(elevEr.earlyDelaySec).toBeCloseTo(expectedElevDelay, 5);
    expect(elevEr.earlyDelaySec).toBeGreaterThan(nearEr.earlyDelaySec * 10);
    expect(elevEr.earlyGain).toBeLessThan(nearEr.earlyGain * 0.65);

    // 3. Far-away source (8 m horizontal): grazing delay drops and air-scatter attenuates reflection
    const farPos: [number, number, number] = [0, 7.0, 0.5];
    const farEr = computeEarlyReflection(farPos, camPos, { floorZ: 0, surface: 'wood' });
    expect(farEr.earlyDelaySec).toBeGreaterThan(0);
    expect(farEr.earlyDelaySec).toBeLessThan(elevEr.earlyDelaySec);
    expect(farEr.earlyGain).toBeLessThan(nearEr.earlyGain);
    expect(farEr.earlyLowpassHz).toBeLessThan(nearEr.earlyLowpassHz);

    // 4. Surface material reflectivity & HF absorption ordering: concrete > wood > carpet
    const concreteEr = computeEarlyReflection(elevatedPos, camPos, { floorZ: 0, surface: 'concrete' });
    const carpetEr = computeEarlyReflection(elevatedPos, camPos, { floorZ: 0, surface: 'carpet' });
    expect(concreteEr.earlyGain).toBeGreaterThan(elevEr.earlyGain);
    expect(elevEr.earlyGain).toBeGreaterThan(carpetEr.earlyGain);
    expect(concreteEr.earlyLowpassHz).toBeGreaterThan(elevEr.earlyLowpassHz);
    expect(elevEr.earlyLowpassHz).toBeGreaterThan(carpetEr.earlyLowpassHz);

    // 5. Enclosing side wall closer than floor can dominate early reflection
    const wallEr = computeEarlyReflection([0.9, 0, 1.2], [0.5, -0.8, 1.2], {
      floorZ: 0,
      maxX: 1.0,
      surface: 'concrete',
    });
    expect(wallEr.surface).toBe('wall');
    expect(wallEr.earlyGain).toBeGreaterThan(0.5);

    // 6. Sub-floor or NaN coordinates return zero cleanly
    expect(computeEarlyReflection([0, 0, -0.2], camPos, { floorZ: 0 }).earlyGain).toBe(0);
    expect(computeEarlyReflection([Number.NaN, 0, 0.5], camPos, { floorZ: 0 }).earlyGain).toBe(0);
  });

  it('models brass_bell on-axis brightness and off-axis 90°-180° HF beaming rolloff', () => {
    const srcPos: [number, number, number] = [0, 0, 0.5];
    // Bell pointing along +X
    const bellProfile: SourceDirectivityProfile = {
      kind: 'brass_bell',
      worldAxis: [1, 0, 0],
    };

    const atAngle = (deg: number) => {
      const rad = (deg * Math.PI) / 180;
      const camPos: [number, number, number] = [
        srcPos[0] + 1.5 * Math.cos(rad),
        srcPos[1] + 1.5 * Math.sin(rad),
        srcPos[2],
      ];
      return computeSourceDirectivity(srcPos, camPos, bellProfile);
    };

    const deg0 = atAngle(0);
    const deg45 = atAngle(45);
    const deg90 = atAngle(90);
    const deg135 = atAngle(135);
    const deg180 = atAngle(180);

    // On-axis (0°): full HF brightness up to 18 kHz and unity gain
    expect(deg0.directivityLowpassHz).toBeCloseTo(DIRECTIVITY_MAX_HZ, 0);
    expect(deg0.directivityGain).toBeCloseTo(1.0, 3);

    // Monotonic HF rolloff and level drop from 0° -> 45° -> 90° -> 135° -> 180°
    expect(deg45.directivityLowpassHz).toBeLessThan(deg0.directivityLowpassHz);
    expect(deg90.directivityLowpassHz).toBeLessThan(deg45.directivityLowpassHz);
    expect(deg135.directivityLowpassHz).toBeLessThan(deg90.directivityLowpassHz);
    expect(deg180.directivityLowpassHz).toBeLessThan(deg135.directivityLowpassHz);

    // Off-axis 90°-180° lands in ~2.5-4.5 kHz HF beaming band with moderate level drop
    expect(deg90.directivityLowpassHz).toBeGreaterThanOrEqual(3000);
    expect(deg90.directivityLowpassHz).toBeLessThanOrEqual(4500);
    expect(deg180.directivityLowpassHz).toBeGreaterThanOrEqual(2200);
    expect(deg180.directivityLowpassHz).toBeLessThanOrEqual(3000);

    expect(deg90.directivityGain).toBeLessThan(deg0.directivityGain);
    expect(deg180.directivityGain).toBeLessThan(deg90.directivityGain);
    expect(deg180.directivityGain).toBeGreaterThan(0.4);
  });

  it('models dipole |cos(theta)| radiation lobes + monopole floor on bars/strings across 0° -> 90° -> 180° orbit', () => {
    const srcPos: [number, number, number] = [0, 0, 0.4];
    // Horizontal marimba bar radiating primarily along +Z / -Z normal
    const barDipole: SourceDirectivityProfile = {
      kind: 'dipole',
      worldAxis: [0, 0, 1],
      monopoleFloor: 0.24,
    };

    const atElevationFromNormal = (deg: number) => {
      const rad = (deg * Math.PI) / 180;
      const camPos: [number, number, number] = [
        srcPos[0] + 1.2 * Math.sin(rad),
        srcPos[1],
        srcPos[2] + 1.2 * Math.cos(rad),
      ];
      return computeSourceDirectivity(srcPos, camPos, barDipole);
    };

    const deg0 = atElevationFromNormal(0);
    const deg45 = atElevationFromNormal(45);
    const deg90 = atElevationFromNormal(90);
    const deg135 = atElevationFromNormal(135);
    const deg180 = atElevationFromNormal(180);

    // Symmetric front (0°) and back (180°) lobes with deep dipole null at 90° edge-on
    expect(deg0.directivityGain).toBeCloseTo(1.0, 3);
    expect(deg180.directivityGain).toBeCloseTo(1.0, 3);
    expect(deg90.directivityGain).toBeCloseTo(0.24, 3);
    expect(deg45.directivityGain).toBeCloseTo(deg135.directivityGain, 3);
    expect(deg45.directivityGain).toBeGreaterThan(deg90.directivityGain);
    expect(deg45.directivityGain).toBeLessThan(deg0.directivityGain);

    // Omni source stays completely isotropic at all orbit angles
    const omni: SourceDirectivityProfile = { kind: 'omni', worldAxis: [0, 0, 1] };
    expect(computeSourceDirectivity(srcPos, [1.2, 0, 0.4], omni).directivityGain).toBe(1.0);
    expect(computeSourceDirectivity(srcPos, [1.2, 0, 0.4], omni).directivityLowpassHz).toBe(DIRECTIVITY_MAX_HZ);
  });

  it('infers directivity profiles and live world axes from SceneNode + DataMirror.xmat', () => {
    // 1. Brass horn with local +Z bore rotated 90° around Y (so local +Z -> world +X)
    const hornNode: SceneNode = {
      id: 'trumpet_1',
      name: 'Trumpet',
      windInstrument: { exciter: 'brass_lip', breathKPa: 3.5, embouchureHz: 233 },
      geoms: [{ name: 'bore', type: 'cylinder', size: [0.02, 0.25] }],
      joints: [],
      children: [],
    };
    const modelMirror = { _idMaps: { body: { trumpet_1: 1, marimba_c4: 2 } } };
    // Body 1: 90° pitch around +Y: [0,0,1; 0,1,0; -1,0,0] -> maps local [0,0,1] to world [1,0,0]
    // Body 2: identity
    const dataMirror = {
      xmat: new Float64Array([
        1, 0, 0, 0, 1, 0, 0, 0, 1,
        0, 0, 1, 0, 1, 0, -1, 0, 0,
        1, 0, 0, 0, 1, 0, 0, 0, 1,
      ]),
    };

    const hornProfile = inferSourceDirectivityProfile(hornNode, dataMirror, modelMirror);
    expect(hornProfile.kind).toBe('brass_bell');
    expect(hornProfile.worldAxis[0]).toBeCloseTo(1, 5);
    expect(hornProfile.worldAxis[1]).toBeCloseTo(0, 5);
    expect(hornProfile.worldAxis[2]).toBeCloseTo(0, 5);

    // 2. Open marimba bar (thin box) -> dipole along thinnest Z axis
    const barNode: SceneNode = {
      id: 'marimba_c4',
      name: 'Marimba Bar C4',
      deformMaterial: 'hardwood',
      geoms: [{ name: 'bar', type: 'box', size: [0.18, 0.028, 0.009] }],
      joints: [],
      children: [],
    };
    const barProfile = inferSourceDirectivityProfile(barNode, dataMirror, modelMirror);
    expect(barProfile.kind).toBe('dipole');
    expect(barProfile.worldAxis).toEqual([0, 0, 1]);

    // 3. Taut string -> dipole perpendicular to string span
    const stringNode: SceneNode = {
      id: 'lyre_a3',
      name: 'Lyre String A3',
      acousticString: { material: 'nylon', diameterMm: 0.7, tensionN: 55 },
      geoms: [{ name: 'wire', type: 'capsule', fromto: [-0.25, 0, 0, 0.25, 0, 0], size: [0.001] }],
      joints: [],
      children: [],
    };
    const stringProfile = inferSourceDirectivityProfile(stringNode);
    expect(stringProfile.kind).toBe('dipole');
    expect(Math.abs(stringProfile.worldAxis[0])).toBeLessThan(1e-5);
    expect(stringProfile.worldAxis[2]).toBeCloseTo(1, 5);

    // 4. Chunky sphere -> omni
    const ballNode: SceneNode = {
      id: 'steel_ball',
      name: 'Steel Ball',
      geoms: [{ name: 'sphere', type: 'sphere', size: [0.03] }],
      joints: [],
      children: [],
    };
    expect(inferSourceDirectivityProfile(ballNode).kind).toBe('omni');

    // 5. Scene floor detection + Three.js <-> MuJoCo coordinate roundtrip
    expect(inferSceneFloorZ([barNode])).toBe(0);
    expect(
      inferSceneFloorZ([
        {
          id: 'table_plane',
          name: 'Table',
          pos: [0, 0, 0.75],
          geoms: [{ name: 'top', type: 'plane', size: [2, 2, 0.01] }],
          joints: [],
          children: [],
        },
      ]),
    ).toBeCloseTo(0.75, 5);
    expect(threeWorldToMuJoCoWorld([0.3, 0.8, -0.5])).toEqual([0.3, 0.5, 0.8]);
  });

  it('wires directivity and early reflections through resolveSpatialAcousticParams, createSpatialSend, and createSpatialStage', () => {
    const srcPos: [number, number, number] = [0, 0, 0.35];
    const bellProfile: SourceDirectivityProfile = { kind: 'brass_bell', worldAxis: [1, 0, 0] };

    // Camera on-axis (+X) vs off-axis (-X behind bell)
    const camFront = makeCameraAtMuJoCoPos(1.2, 0, 0.35);
    const camBack = makeCameraAtMuJoCoPos(-1.2, 0, 0.35);

    const frontParams = resolveSpatialAcousticParams(srcPos, camFront, 1.0, {
      directivity: bellProfile,
      floorZ: 0,
    });
    const backParams = resolveSpatialAcousticParams(srcPos, camBack, 1.0, {
      directivity: bellProfile,
      floorZ: 0,
    });

    expect(frontParams.directivityLowpassHz).toBeCloseTo(18000, 0);
    expect(backParams.directivityLowpassHz).toBeLessThan(3200);
    expect(backParams.directivityGain!).toBeLessThan(frontParams.directivityGain!);
    expect(frontParams.earlyReflectionDelaySec).toBeGreaterThan(0);
    expect(frontParams.earlyReflectionGain).toBeGreaterThan(0.15);

    // Backwards compatibility: omitting options leaves directivity & early fields undefined
    const legacyParams = resolveSpatialAcousticParams(srcPos, camFront, 1.0);
    expect(legacyParams.directivityGain).toBeUndefined();
    expect(legacyParams.earlyReflectionGain).toBeUndefined();
    expect(resolveSpatialAcousticParams(srcPos, null)).toEqual(DEFAULT_SPATIAL_PARAMS);

    // `createSpatialSend` combines gain, uses min(airLp, directivityLp), and wires parallel early tap
    const bag = createMockAudioCtx({ withDelay: true });
    const send = createSpatialSend(bag.ctx, bag.ctx.destination, {
      pan: 0,
      distanceGain: 0.8,
      directivityGain: 0.5,
      airLowpassHz: 14000,
      directivityLowpassHz: 3200,
      itdSec: 0,
      earlyReflectionDelaySec: 0.0024,
      earlyReflectionGain: 0.38,
    });
    expect(send.input).not.toBe(bag.ctx.destination);
    expect(bag.biquads).toHaveLength(1);
    expect(bag.biquads[0].frequency.value).toBeCloseTo(3200, 1);
    // Primary gain combines 0.8 * 0.5 = 0.4; early tap gain is 0.38
    expect(bag.gains.some((g) => Math.abs(g.gain.value - 0.4) < 1e-4)).toBe(true);
    expect(bag.gains.some((g) => Math.abs(g.gain.value - 0.38) < 1e-4)).toBe(true);
    expect(bag.delays).toHaveLength(1);
    expect(bag.delays[0].delayTime.value).toBeCloseTo(0.0024, 5);
    send.disconnect();
    expect(bag.delays[0].disconnectCalls).toBe(1);

    // Graceful degradation when `createDelay` is unavailable in mock AudioContext
    const noDelayBag = createMockAudioCtx({ withDelay: false });
    const fallbackSend = createSpatialSend(noDelayBag.ctx, noDelayBag.ctx.destination, backParams);
    expect(fallbackSend.input).not.toBe(noDelayBag.ctx.destination);
    expect(noDelayBag.delays).toHaveLength(0);
    expect(() => fallbackSend.disconnect()).not.toThrow();

    // `createSpatialStage` dynamically tracks directivity + early reflections across camera orbits
    const stageBag = createMockAudioCtx({ withDelay: true });
    const stage = createSpatialStage(stageBag.ctx, stageBag.ctx.destination, {
      initial: frontParams,
    });
    expect(stage.earlyDelay).not.toBeNull();
    expect(stage.earlyGain).not.toBeNull();
    expect(stage.earlyGain!.gain.value).toBeCloseTo(frontParams.earlyReflectionGain!, 4);
    expect(stage.airLowpass!.frequency.value).toBeCloseTo(frontParams.airLowpassHz, 1);

    // Orbit behind the brass bell -> lowpass drops to directivityLowpassHz, gain drops
    stage.apply(backParams, 1.0, false);
    expect(stage.airLowpass!.frequency.value).toBeCloseTo(backParams.directivityLowpassHz!, 1);
    expect(stage.gain!.gain.value).toBeCloseTo(
      backParams.distanceGain * backParams.directivityGain!,
      3,
    );

    // Clear early reflections -> earlyGain ramps to 0 cleanly
    stage.apply({ ...backParams, earlyReflectionGain: 0 }, 1.2, false);
    expect(stage.earlyGain!.gain.value).toBe(0);
    stage.disconnect();
  });
});

import { beforeEach, describe, expect, it } from 'vitest';
import type { SceneNode } from '../src/types/scene';
import {
  bakeHighResStereoBodyIrGpu,
  buildFdtdBodyIrWgsl,
  clearHighResStereoBodyIrCache,
  getCachedHighResStereoBodyIr,
  requestHighResStereoBodyIr,
  resolveOrthotropicRatio,
  simulateOrthotropicStereoBodyIrCpu,
} from '../src/utils/acoustics/fdtdBodyIrGpu';
import { createResampledConvolver } from '../src/utils/modalAudioWorklet';
import type { VibroAcousticMaterialSpec } from '../src/utils/solidAcoustics3D';

function makeHollowSoundbox(opts: {
  id: string;
  deformMaterial?: SceneNode['deformMaterial'];
  portOffsetX?: number;
  withAsymmetricBracing?: boolean;
}): SceneNode {
  // 260 mm wide (X) x 400 mm long (Y) x 90 mm deep (Z) hollow soundbox with 8 mm walls
  const portX = opts.portOffsetX ?? 0;
  const children: SceneNode[] = [];
  if (opts.withAsymmetricBracing) {
    // Internal spruce bass bar under the -X side of the top plate
    children.push({
      id: `${opts.id}_bassbar`,
      name: 'Bass Bar',
      pos: [-0.055, 0, 0.022],
      geoms: [
        {
          name: 'bar',
          type: 'box',
          size: [0.012, 0.14, 0.014],
          pos: [0, 0, 0],
        },
      ],
    });
    // Internal spruce soundpost coupling top <-> back on the +X side
    children.push({
      id: `${opts.id}_soundpost`,
      name: 'Soundpost',
      pos: [0.048, -0.02, 0],
      geoms: [
        {
          name: 'post',
          type: 'cylinder',
          size: [0.012, 0.04],
          pos: [0, 0, 0],
        },
      ],
    });
  }

  return {
    id: opts.id,
    name: opts.id,
    deformMaterial: opts.deformMaterial ?? 'softwood',
    csgEnabled: true,
    geoms: [
      // Outer shell: 260 x 400 x 90 mm
      {
        name: 'outer',
        type: 'box',
        csg: 'union',
        size: [0.13, 0.20, 0.045],
        pos: [0, 0, 0],
      },
      // Hollow interior cavity: leaves ~12 mm walls
      {
        name: 'cavity',
        type: 'box',
        csg: 'difference',
        size: [0.114, 0.184, 0.033],
        pos: [0, 0, 0],
      },
      // Soundhole through +Z top plate
      {
        name: 'soundhole',
        type: 'cylinder',
        csg: 'difference',
        size: [0.032, 0.025],
        pos: [portX, 0.02, 0.038],
      },
    ],
    children,
  };
}

function computeSpectralMetrics(ir: Float32Array, sampleRate: number): { centroidHz: number; peakHz: number } {
  // Compute real DFT magnitude spectrum over 80..4000 Hz (10 Hz resolution)
  const n = Math.min(ir.length, 2048);
  let weightedSum = 0;
  let magSum = 0;
  let bestMag = -1;
  let peakHz = 0;

  for (let f = 80; f <= 4000; f += 15) {
    const omega = (2 * Math.PI * f) / sampleRate;
    let re = 0;
    let im = 0;
    for (let k = 0; k < n; k++) {
      const x = ir[k];
      const ang = omega * k;
      re += x * Math.cos(ang);
      im -= x * Math.sin(ang);
    }
    const mag = Math.hypot(re, im);
    weightedSum += f * mag;
    magSum += mag;
    if (mag > bestMag) {
      bestMag = mag;
      peakHz = f;
    }
  }
  return {
    centroidHz: magSum > 1e-12 ? weightedSum / magSum : 0,
    peakHz,
  };
}

function pearsonCorrelation(a: Float32Array, b: Float32Array): number {
  const n = Math.min(a.length, b.length);
  let meanA = 0;
  let meanB = 0;
  for (let i = 0; i < n; i++) {
    meanA += a[i];
    meanB += b[i];
  }
  meanA /= n;
  meanB /= n;
  let num = 0;
  let denA = 0;
  let denB = 0;
  for (let i = 0; i < n; i++) {
    const da = a[i] - meanA;
    const db = b[i] - meanB;
    num += da * db;
    denA += da * da;
    denB += db * db;
  }
  const den = Math.sqrt(denA * denB);
  return den > 1e-15 ? num / den : 0;
}

function normalizedL2Diff(a: Float32Array, b: Float32Array): number {
  const n = Math.min(a.length, b.length);
  let diffSq = 0;
  let energySq = 0;
  for (let i = 0; i < n; i++) {
    const d = a[i] - b[i];
    diffSq += d * d;
    energySq += 0.5 * (a[i] * a[i] + b[i] * b[i]);
  }
  return energySq > 1e-15 ? Math.sqrt(diffSq / energySq) : 0;
}

function makeMockAudioContext(sampleRate = 48000): AudioContext {
  const createBuffer = (channels: number, length: number, sr: number) => {
    const data = Array.from({ length: channels }, () => new Float32Array(length));
    return {
      numberOfChannels: channels,
      length,
      sampleRate: sr,
      duration: length / sr,
      getChannelData: (ch: number) => data[ch],
    } as unknown as AudioBuffer;
  };
  const createConvolver = () =>
    ({
      buffer: null as AudioBuffer | null,
      normalize: true,
    }) as unknown as ConvolverNode;

  return {
    sampleRate,
    createBuffer,
    createConvolver,
  } as unknown as AudioContext;
}

describe('High-Res Orthotropic Stereo 3D FDTD Body IR (WebGPU + CPU fallback)', () => {
  beforeEach(() => {
    clearHighResStereoBodyIrCache();
  });

  it('resolves orthotropic ratios for wood vs isotropic materials', () => {
    const softwoodNode: SceneNode = { id: 'spruce', name: 'spruce', deformMaterial: 'softwood', geoms: [] };
    const hardwoodNode: SceneNode = { id: 'maple', name: 'maple', deformMaterial: 'hardwood', geoms: [] };
    const steelNode: SceneNode = { id: 'steel', name: 'steel', deformMaterial: 'steel', geoms: [] };
    const glassNode: SceneNode = { id: 'glass', name: 'glass', deformMaterial: 'glass', geoms: [] };

    const baseMat: VibroAcousticMaterialSpec = { modulusGPa: 11, density: 420, qualityQ: 115 };
    expect(resolveOrthotropicRatio(softwoodNode, baseMat)).toBe(12);
    expect(resolveOrthotropicRatio(hardwoodNode, baseMat)).toBe(9);
    expect(resolveOrthotropicRatio(steelNode, baseMat)).toBe(1);
    expect(resolveOrthotropicRatio(glassNode, baseMat)).toBe(1);
    expect(resolveOrthotropicRatio(steelNode, { ...baseMat, orthotropicRatio: 14 })).toBe(14);
  });

  it('orthotropic wood (E_L / E_T = 12) shifts body IR spectral centroid and mode peaks vs isotropic (1)', () => {
    const box = makeHollowSoundbox({ id: 'spruce_ortho_test', deformMaterial: 'softwood' });
    const mat: VibroAcousticMaterialSpec = { modulusGPa: 12.0, density: 430, qualityQ: 120 };

    const irIso = simulateOrthotropicStereoBodyIrCpu(box, { ...mat, orthotropicRatio: 1 }, null, null, [0, 0, 0.042], {
      nOutSamples: 2048,
    });
    const irOrtho = simulateOrthotropicStereoBodyIrCpu(box, { ...mat, orthotropicRatio: 12 }, null, null, [0, 0, 0.042], {
      nOutSamples: 2048,
    });

    expect(irIso).not.toBeNull();
    expect(irOrtho).not.toBeNull();

    const specIso = computeSpectralMetrics(irIso!.ir, irIso!.sampleRate);
    const specOrtho = computeSpectralMetrics(irOrtho!.ir, irOrtho!.sampleRate);

    // Lower cross-grain stiffness E_T = E_L / 12 softens transverse bending modes,
    // measurably shifting the spectral centroid and mode distribution compared to isotropic!
    expect(Math.abs(specOrtho.centroidHz - specIso.centroidHz)).toBeGreaterThan(25);
    expect(specOrtho.centroidHz).toBeLessThan(specIso.centroidHz);
    expect(normalizedL2Diff(irIso!.ir, irOrtho!.ir)).toBeGreaterThan(0.15);
  });

  it('produces matched L/R channels for symmetric geometry and measurable stereo decorrelation for asymmetric geometry', () => {
    const mat: VibroAcousticMaterialSpec = { modulusGPa: 11.5, density: 420, qualityQ: 115, orthotropicRatio: 12 };

    const symBox = makeHollowSoundbox({
      id: 'sym_box',
      portOffsetX: 0,
      withAsymmetricBracing: false,
    });
    const symRes = simulateOrthotropicStereoBodyIrCpu(symBox, mat, null, null, [0, 0, 0.042], {
      nOutSamples: 2048,
    });
    expect(symRes).not.toBeNull();
    expect(symRes!.irLeft).toBeDefined();
    expect(symRes!.irRight).toBeDefined();

    const symCorr = pearsonCorrelation(symRes!.irLeft!, symRes!.irRight!);
    const symDiff = normalizedL2Diff(symRes!.irLeft!, symRes!.irRight!);
    expect(symCorr).toBeGreaterThan(0.995);
    expect(symDiff).toBeLessThan(0.02);

    const asymBox = makeHollowSoundbox({
      id: 'asym_box',
      portOffsetX: 0.062,
      withAsymmetricBracing: true,
    });
    const asymRes = simulateOrthotropicStereoBodyIrCpu(asymBox, mat, null, null, [0.025, 0, 0.042], {
      nOutSamples: 2048,
    });
    expect(asymRes).not.toBeNull();
    expect(asymRes!.irLeft).toBeDefined();
    expect(asymRes!.irRight).toBeDefined();

    const asymCorr = pearsonCorrelation(asymRes!.irLeft!, asymRes!.irRight!);
    const asymDiff = normalizedL2Diff(asymRes!.irLeft!, asymRes!.irRight!);
    expect(asymDiff).toBeGreaterThan(0.05);
    expect(asymCorr).toBeLessThan(0.995);

    // Mono `ir` must equal 0.5 * (irLeft + irRight)
    for (let i = 0; i < asymRes!.ir.length; i++) {
      expect(asymRes!.ir[i]).toBeCloseTo(0.5 * (asymRes!.irLeft![i] + asymRes!.irRight![i]), 5);
    }
  });

  it('produces finite, non-zero, normalized IRs and creates 2-channel stereo AudioBuffer in createResampledConvolver', () => {
    const mat: VibroAcousticMaterialSpec = { modulusGPa: 11.5, density: 420, qualityQ: 115, orthotropicRatio: 12 };
    const asymBox = makeHollowSoundbox({
      id: 'stereo_conv_box',
      portOffsetX: 0.055,
      withAsymmetricBracing: true,
    });
    const res = simulateOrthotropicStereoBodyIrCpu(asymBox, mat, null, null, [0.02, 0, 0.042], {
      nOutSamples: 2048,
    });
    expect(res).not.toBeNull();
    expect(res!.sampleRate).toBe(48000);
    expect(res!.isHighRes).toBe(true);
    expect(res!.irLeft).toBeInstanceOf(Float32Array);
    expect(res!.irRight).toBeInstanceOf(Float32Array);

    const checkChannel = (arr: Float32Array) => {
      let peak = 0;
      let energy = 0;
      for (let i = 0; i < arr.length; i++) {
        expect(Number.isFinite(arr[i])).toBe(true);
        const a = Math.abs(arr[i]);
        if (a > peak) peak = a;
        energy += arr[i] * arr[i];
      }
      expect(peak).toBeGreaterThan(1e-4);
      expect(peak).toBeLessThanOrEqual(0.7201);
      expect(energy).toBeGreaterThan(1e-6);
    };

    checkChannel(res!.ir);
    checkChannel(res!.irLeft!);
    checkChannel(res!.irRight!);

    // Stereo ConvolverNode builds a 2-channel AudioBuffer preserving L/R channels
    const mockCtx = makeMockAudioContext(48000);
    const stereoConv = createResampledConvolver(mockCtx, res!.irLeft!, res!.sampleRate, res!.irRight!);
    expect(stereoConv).not.toBeNull();
    expect(stereoConv!.buffer).not.toBeNull();
    expect(stereoConv!.buffer!.numberOfChannels).toBe(2);
    const ch0 = stereoConv!.buffer!.getChannelData(0);
    const ch1 = stereoConv!.buffer!.getChannelData(1);
    expect(normalizedL2Diff(ch0, ch1)).toBeGreaterThan(0.05);

    // Mono fallback when irRight is omitted builds a 1-channel AudioBuffer
    const monoConv = createResampledConvolver(mockCtx, res!.ir, res!.sampleRate);
    expect(monoConv).not.toBeNull();
    expect(monoConv!.buffer!.numberOfChannels).toBe(1);
  });

  it('falls back cleanly when navigator.gpu is absent and deduplicates/caches async requests', async () => {
    const box = makeHollowSoundbox({ id: 'fallback_box', portOffsetX: 0.04 });
    const mat: VibroAcousticMaterialSpec = { modulusGPa: 11.0, density: 420, qualityQ: 115 };

    // In Node/Vitest navigator.gpu is absent -> GPU path returns null without throwing
    const gpuOnly = await bakeHighResStereoBodyIrGpu(box, mat, null, null, undefined, { nOutSamples: 2048 });
    expect(gpuOnly).toBeNull();

    // WGSL compute shader source is well-formed and contains all compute entry points
    const wgsl = buildFdtdBodyIrWgsl();
    expect(wgsl).toContain('fn solidLaplacian');
    expect(wgsl).toContain('fn solidVelStep');
    expect(wgsl).toContain('fn airVelocity');
    expect(wgsl).toContain('fn airPressure');
    expect(wgsl).toContain('fn airMurBoundary');
    expect(wgsl).toContain('fn micReadout');

    // Concurrent calls with identical signature share one in-flight bake and populate the cache
    const p1 = requestHighResStereoBodyIr(box, mat, null, null, undefined, { nOutSamples: 2048 });
    const p2 = requestHighResStereoBodyIr(box, mat, null, null, undefined, { nOutSamples: 2048 });
    expect(p1).toBe(p2);

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).not.toBeNull();
    expect(r1).toBe(r2);
    expect(r1!.isHighRes).toBe(true);
    expect(r1!.irLeft).toBeDefined();
    expect(r1!.irRight).toBeDefined();

    // Subsequent lookup hits cache directly
    const cached = getCachedHighResStereoBodyIr(r1!.signature);
    expect(cached).toBe(r1);
  });
});

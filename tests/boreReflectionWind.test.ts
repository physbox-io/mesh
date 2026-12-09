import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { windInstrumentsPreset } from '../src/presets/windInstruments';
import type { SceneNode } from '../src/types/scene';
import {
  cavityReferenceImpedance,
  characteristicImpedance,
  computeBranchedHornImpedance,
  computeHelmholtzCavityImpedance,
  computeReflectionIrFromImpedance,
  computeTubeImpedance,
  extractImpedanceResonancePeaks,
  fftRadix2,
  predictHelmholtzFrequencyHz,
  type BranchedHornParams,
  type HelmholtzCavityParams,
} from '../src/utils/acoustics/boreReflectionIr';
import { extractBoreWaveguide } from '../src/utils/windAcoustics';

interface WindWorkletInstance {
  port: {
    onmessage: ((ev: { data: unknown }) => void) | null;
    postMessage: (msg: unknown) => void;
  };
  process: (inputs: Float32Array[][], outputs: Float32Array[][]) => boolean;
}

function instantiateWindProcessor(sampleRate = 48000): WindWorkletInstance {
  const src = fs.readFileSync(
    path.resolve(__dirname, '../public/windBoreProcessor.js'),
    'utf8',
  );
  let RegisteredCtor: (new () => WindWorkletInstance) | null = null;

  class MockWorkletProcessor {
    port = {
      onmessage: null as ((ev: { data: unknown }) => void) | null,
      postMessage: () => {},
    };
  }

  const runner = new Function(
    'AudioWorkletProcessor',
    'sampleRate',
    'registerProcessor',
    src,
  );
  runner(
    MockWorkletProcessor,
    sampleRate,
    (name: string, ctor: new () => WindWorkletInstance) => {
      if (name === 'physbox-wind-bore') RegisteredCtor = ctor;
    },
  );
  if (!RegisteredCtor) {
    throw new Error('physbox-wind-bore processor did not register');
  }
  return new (RegisteredCtor as new () => WindWorkletInstance)();
}

function renderSamples(proc: WindWorkletInstance, totalSamples: number): Float32Array {
  const out = new Float32Array(totalSamples);
  const block = new Float32Array(128);
  let offset = 0;
  while (offset < totalSamples) {
    block.fill(0);
    proc.process([], [[block]]);
    const n = Math.min(128, totalSamples - offset);
    out.set(block.subarray(0, n), offset);
    offset += n;
  }
  return out;
}

function rmsOf(signal: Float32Array, start: number, len: number): number {
  let sumSq = 0;
  for (let i = 0; i < len; i++) {
    const v = signal[start + i];
    sumSq += v * v;
  }
  return Math.sqrt(sumSq / Math.max(1, len));
}

function dominantFrequencyHz(
  signal: Float32Array,
  start: number,
  len: number,
  sr: number,
  fMin: number,
  fMax: number,
): number {
  const magAt = (f: number): number => {
    let re = 0;
    let im = 0;
    const w = (2 * Math.PI * f) / sr;
    for (let i = 0; i < len; i++) {
      const win = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (len - 1));
      const s = signal[start + i] * win;
      re += s * Math.cos(w * i);
      im -= s * Math.sin(w * i);
    }
    return Math.hypot(re, im);
  };
  let bestF = fMin;
  let bestMag = -1;
  const coarseStep = Math.max(2, (fMax - fMin) / 180);
  for (let f = fMin; f <= fMax; f += coarseStep) {
    const mag = magAt(f);
    if (mag > bestMag) {
      bestMag = mag;
      bestF = f;
    }
  }
  const lo = Math.max(fMin, bestF - coarseStep);
  const hi = Math.min(fMax, bestF + coarseStep);
  for (let f = lo; f <= hi; f += 0.5) {
    const mag = magAt(f);
    if (mag > bestMag) {
      bestMag = mag;
      bestF = f;
    }
  }
  return bestF;
}

describe('Bore Reflection Impulse Response r[n] Solver (boreReflectionIr.ts)', () => {
  it('performs exact radix-2 FFT / IFFT round-trip within machine precision', () => {
    const n = 512;
    const origRe = new Float64Array(n);
    const origIm = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      origRe[i] = Math.sin(0.17 * i) + 0.4 * Math.cos(0.63 * i);
      origIm[i] = -0.3 * Math.sin(0.41 * i);
    }
    const re = origRe.slice();
    const im = origIm.slice();
    fftRadix2(re, im, false);
    fftRadix2(re, im, true);

    let maxErr = 0;
    for (let i = 0; i < n; i++) {
      const err = Math.hypot(re[i] - origRe[i], im[i] - origIm[i]);
      if (err > maxErr) maxErr = err;
    }
    expect(maxErr).toBeLessThan(1e-12);
  });

  it('produces causal, passive, physically exact reflection pulses for closed and open cylindrical tubes', () => {
    const sr = 48000;
    const L = 0.349; // 2*L/c = 2.0 ms -> ~96 samples at 48 kHz
    const r = 0.008;
    const z0 = characteristicImpedance(r);

    const closedRes = computeReflectionIrFromImpedance(
      (w) => computeTubeImpedance(w, L, r, true),
      z0,
      { sampleRate: sr, tapCount: 256 },
    );
    const openRes = computeReflectionIrFromImpedance(
      (w) => computeTubeImpedance(w, L, r, false),
      z0,
      { sampleRate: sr, tapCount: 256 },
    );

    // Strict causality & passivity
    expect(closedRes.ir.length).toBe(256);
    expect(closedRes.ir[0]).toBe(0);
    expect(closedRes.maxReflectanceMag).toBeLessThanOrEqual(1.0);
    expect(closedRes.l2Energy).toBeLessThanOrEqual(1.0);
    expect(closedRes.l1Norm).toBeGreaterThan(0.5);
    expect(closedRes.l1Norm).toBeLessThan(20);

    expect(openRes.ir.length).toBe(256);
    expect(openRes.ir[0]).toBe(0);
    expect(openRes.maxReflectanceMag).toBeLessThanOrEqual(1.0);
    expect(openRes.l2Energy).toBeLessThanOrEqual(1.0);

    // Find peak reflection tap index & sign for closed (+) vs open (-)
    let closedPeakIdx = 0;
    let closedPeakVal = 0;
    let openPeakIdx = 0;
    let openPeakVal = 0;
    for (let n = 1; n < 256; n++) {
      if (Math.abs(closedRes.ir[n]) > Math.abs(closedPeakVal)) {
        closedPeakVal = closedRes.ir[n];
        closedPeakIdx = n;
      }
      if (Math.abs(openRes.ir[n]) > Math.abs(openPeakVal)) {
        openPeakVal = openRes.ir[n];
        openPeakIdx = n;
      }
    }

    const expectedClosedTap = Math.round((2 * L * sr) / 349);
    const expectedOpenTap = Math.round((2 * (L + 0.6133 * r) * sr) / 349);
    expect(closedPeakVal).toBeGreaterThan(0.35); // Closed end reflects in-phase (+)
    expect(Math.abs(closedPeakIdx - expectedClosedTap)).toBeLessThanOrEqual(2);
    expect(openPeakVal).toBeLessThan(-0.2); // Open end reflects inverted (-)
    expect(Math.abs(openPeakIdx - expectedOpenTap)).toBeLessThanOrEqual(3);
  });

  it('computes accurate Helmholtz ocarina cavity reflection IR and raises pitch as fingerholes open', () => {
    const sr = 48000;
    const baseParams: HelmholtzCavityParams = {
      volumeM3: 110e-6, // 110 cm^3 sweet-potato ocarina cavity
      mouthRadiusM: 0.0055,
      cavitySpanM: 0.085,
      exciter: 'flute_jet',
      holes: [
        { radiusM: 0.0038, wallM: 0.003, openAmount: 0 },
        { radiusM: 0.0040, wallM: 0.003, openAmount: 0 },
        { radiusM: 0.0042, wallM: 0.003, openAmount: 0 },
      ],
    };
    const openParams: HelmholtzCavityParams = {
      ...baseParams,
      holes: baseParams.holes!.map((h) => ({ ...h, openAmount: 1 })),
    };

    const z0 = characteristicImpedance(baseParams.mouthRadiusM);
    const closedEval = (w: number) => computeHelmholtzCavityImpedance(w, baseParams);
    const openEval = (w: number) => computeHelmholtzCavityImpedance(w, openParams);

    const closedIr = computeReflectionIrFromImpedance(closedEval, z0, { sampleRate: sr, tapCount: 512 });
    const openIr = computeReflectionIrFromImpedance(openEval, z0, { sampleRate: sr, tapCount: 512 });

    expect(closedIr.ir[0]).toBe(0);
    expect(closedIr.maxReflectanceMag).toBeLessThanOrEqual(0.995);
    expect(closedIr.l2Energy).toBeLessThanOrEqual(1.0);
    expect(openIr.ir[0]).toBe(0);
    expect(openIr.maxReflectanceMag).toBeLessThanOrEqual(0.995);

    const fPredClosed = predictHelmholtzFrequencyHz(baseParams);
    const fPredOpen = predictHelmholtzFrequencyHz(openParams);
    expect(fPredOpen).toBeGreaterThan(fPredClosed * 1.45);

    const peaksClosed = extractImpedanceResonancePeaks(closedEval, z0, true);
    const peaksOpen = extractImpedanceResonancePeaks(openEval, z0, true);
    expect(peaksClosed.peaksHz.length).toBeGreaterThan(0);
    expect(peaksOpen.peaksHz.length).toBeGreaterThan(0);
    expect(Math.abs(peaksClosed.peaksHz[0] - fPredClosed) / fPredClosed).toBeLessThan(0.08);
    expect(peaksOpen.peaksHz[0]).toBeGreaterThan(peaksClosed.peaksHz[0] * 1.4);
  });

  it('computes passive causal reflection IR with multi-branch echoes for a Y-branched horn', () => {
    const sr = 48000;
    const params: BranchedHornParams = {
      stemLengthM: 0.14,
      mouthRadiusM: 0.007,
      junctionRadiusM: 0.011,
      branches: [
        { lengthM: 0.22, entryRadiusM: 0.009, exitRadiusM: 0.032, closedEnd: false },
        { lengthM: 0.36, entryRadiusM: 0.009, exitRadiusM: 0.044, closedEnd: false },
      ],
    };
    const z0 = characteristicImpedance(params.mouthRadiusM);
    const res = computeReflectionIrFromImpedance(
      (w) => computeBranchedHornImpedance(w, params),
      z0,
      { sampleRate: sr, tapCount: 512 },
    );
    expect(res.ir.length).toBe(512);
    expect(res.ir[0]).toBe(0);
    expect(res.maxReflectanceMag).toBeLessThanOrEqual(0.995);
    expect(res.l2Energy).toBeLessThanOrEqual(1.0);
    expect(res.l1Norm).toBeGreaterThan(0.2);
  });

  it('clamps non-passive synthetic impedances to guarantee |R(omega)| <= 1', () => {
    const z0 = 200000;
    const res = computeReflectionIrFromImpedance(
      () => ({ re: -50000, im: 10000 }), // Illegal active negative resistance
      z0,
      { sampleRate: 48000, tapCount: 256 },
    );
    expect(res.ir[0]).toBe(0);
    expect(res.maxReflectanceMag).toBeLessThanOrEqual(0.995);
    expect(res.l2Energy).toBeLessThanOrEqual(1.0);
  });
});

describe('Non-Tubular 3D Bore Detection in extractBoreWaveguide', () => {
  it('keeps standard 1D tubular instruments (clarinet & cornet) on kl_ladder mode', () => {
    const clarinet = windInstrumentsPreset.nodes.find((n) => n.id === 'grenadilla_clarinet')!;
    const cornet = windInstrumentsPreset.nodes.find((n) => n.id === 'brass_bugle_horn')!;

    const clBore = extractBoreWaveguide(clarinet)!;
    const coBore = extractBoreWaveguide(cornet)!;

    expect(clBore.boreMode).toBe('kl_ladder');
    expect(clBore.reflectionIr).toBeUndefined();
    expect(coBore.boreMode).toBe('kl_ladder');
    expect(coBore.reflectionIr).toBeUndefined();
  });

  it('detects globular ocarina cavities and Y-branched horns and attaches reflectionIr + Z0', () => {
    const ocarinaNode: SceneNode = {
      id: 'clay_ocarina',
      name: 'Clay Ocarina',
      pos: [0, 0, 0.1],
      geoms: [
        { type: 'ellipsoid', size: [0.048, 0.032, 0.028], pos: [0, 0, 0] },
      ],
      joints: [
        { name: 'oca_hole_1', type: 'slide', axis: [0, 0, 1], range: [0, 0.005] },
        { name: 'oca_hole_2', type: 'slide', axis: [0, 0, 1], range: [0, 0.005] },
      ],
      windInstrument: {
        exciter: 'flute_jet',
        breathKPa: 2.0,
        embouchureHz: 520,
        toneholeJoints: [
          { jointName: 'oca_hole_1', axialFraction: 0.45, diameterMm: 7.5 },
          { jointName: 'oca_hole_2', axialFraction: 0.65, diameterMm: 8.0 },
        ],
      },
    };

    const closedBore = extractBoreWaveguide(ocarinaNode, {})!;
    const openBore = extractBoreWaveguide(ocarinaNode, { oca_hole_1: 0.005, oca_hole_2: 0.005 })!;

    expect(closedBore.boreMode).toBe('reflection');
    expect(closedBore.nonTubularKind).toBe('globular_cavity');
    expect(closedBore.reflectionIr).toBeInstanceOf(Float32Array);
    expect(closedBore.reflectionIr!.length).toBe(512);
    expect(closedBore.characteristicImpedanceZ0).toBeGreaterThan(1000);

    expect(openBore.boreMode).toBe('reflection');
    expect(openBore.reflectionIr).toBeInstanceOf(Float32Array);
    expect(openBore.resonantModesHz[0]).toBeGreaterThan(closedBore.resonantModesHz[0] * 1.25);

    const branchedHornNode: SceneNode = {
      id: 'twin_bell_horn',
      name: 'Twin Bell Horn',
      pos: [0, 0, 0.2],
      geoms: [
        { type: 'cylinder', fromto: [0, 0, 0, 0.18, 0, 0], size: [0.011] },
        { type: 'cylinder', fromto: [0.18, 0, 0, 0.42, 0.14, 0], size: [0.022] },
        { type: 'cylinder', fromto: [0.18, 0, 0, 0.48, -0.16, 0], size: [0.028] },
      ],
      windInstrument: {
        exciter: 'brass_lip',
        breathKPa: 3.5,
        embouchureHz: 350,
      },
    };

    const branchedBore = extractBoreWaveguide(branchedHornNode)!;
    expect(branchedBore.boreMode).toBe('reflection');
    expect(branchedBore.nonTubularKind).toBe('branched_horn');
    expect(branchedBore.reflectionIr).toBeInstanceOf(Float32Array);
    expect(branchedBore.reflectionIr!.length).toBe(512);
  });
});

describe('WindBoreProcessor in Reflection-Function Mode', () => {
  it('self-oscillates cleanly at the Helmholtz cavity resonance with flute_jet and shifts pitch when fingerholes open', () => {
    const sr = 48000;
    const closedParams: HelmholtzCavityParams = {
      volumeM3: 110e-6,
      mouthRadiusM: 0.0055,
      cavitySpanM: 0.085,
      exciter: 'flute_jet',
      holes: [
        { radiusM: 0.004, wallM: 0.003, openAmount: 0 },
        { radiusM: 0.0042, wallM: 0.003, openAmount: 0 },
      ],
    };
    const openParams: HelmholtzCavityParams = {
      ...closedParams,
      holes: closedParams.holes!.map((h) => ({ ...h, openAmount: 1 })),
    };

    const z0 = cavityReferenceImpedance(closedParams);
    const closedEval = (w: number) => computeHelmholtzCavityImpedance(w, closedParams);
    const openEval = (w: number) => computeHelmholtzCavityImpedance(w, openParams);
    const closedIr = computeReflectionIrFromImpedance(closedEval, z0, { sampleRate: sr, tapCount: 512 });
    const openIr = computeReflectionIrFromImpedance(openEval, z0, { sampleRate: sr, tapCount: 512 });
    const fClosedTarget = extractImpedanceResonancePeaks(closedEval, z0, true).peaksHz[0];
    const fOpenTarget = extractImpedanceResonancePeaks(openEval, z0, true).peaksHz[0];

    const procClosed = instantiateWindProcessor(sr);
    procClosed.port.onmessage?.({
      data: {
        type: 'UPDATE',
        exciter: 'flute_jet',
        breathKPa: 2.2,
        embouchureHz: fClosedTarget,
        bellCutoffHz: 2400,
        boreMode: 'reflection',
        reflectionIr: closedIr.ir,
        isFresh: true,
      },
    });
    const pcmClosed = renderSamples(procClosed, Math.round(sr * 0.35));
    for (let i = 0; i < pcmClosed.length; i++) {
      expect(Number.isFinite(pcmClosed[i])).toBe(true);
    }
    const rmsClosed = rmsOf(pcmClosed, Math.round(sr * 0.14), Math.round(sr * 0.16));
    expect(rmsClosed).toBeGreaterThan(0.02);
    expect(rmsClosed).toBeLessThan(1.0);
    const fClosedMeas = dominantFrequencyHz(pcmClosed, Math.round(sr * 0.14), Math.round(sr * 0.16), sr, 180, 1400);
    expect(
      Math.abs(fClosedMeas - fClosedTarget) / fClosedTarget,
      `ocarina closed: measured ${fClosedMeas.toFixed(1)} Hz vs cavity ${fClosedTarget.toFixed(1)} Hz`,
    ).toBeLessThan(0.06);

    const procOpen = instantiateWindProcessor(sr);
    procOpen.port.onmessage?.({
      data: {
        type: 'UPDATE',
        exciter: 'flute_jet',
        breathKPa: 2.2,
        embouchureHz: fOpenTarget,
        bellCutoffHz: 2400,
        boreMode: 'reflection',
        reflectionIr: openIr.ir,
        isFresh: true,
      },
    });
    const pcmOpen = renderSamples(procOpen, Math.round(sr * 0.35));
    const rmsOpen = rmsOf(pcmOpen, Math.round(sr * 0.14), Math.round(sr * 0.16));
    expect(rmsOpen).toBeGreaterThan(0.02);
    const fOpenMeas = dominantFrequencyHz(pcmOpen, Math.round(sr * 0.14), Math.round(sr * 0.16), sr, 250, 1800);
    expect(fOpenMeas).toBeGreaterThan(fClosedMeas * 1.3);
  });

  it('self-oscillates cleanly in reflection mode with reed and brass_lip exciters', () => {
    const sr = 48000;
    // 1. Reed coupled to open cylindrical tube reflection IR (fundamental ~ c / (4*L))
    const L = 0.349;
    const r = 0.0075;
    const z0Tube = characteristicImpedance(r);
    const tubeEval = (w: number) => computeTubeImpedance(w, L, r, false);
    const tubeIr = computeReflectionIrFromImpedance(tubeEval, z0Tube, { sampleRate: sr, tapCount: 256 });
    const fTubeTarget = extractImpedanceResonancePeaks(tubeEval, z0Tube, false).peaksHz[0];

    const procReed = instantiateWindProcessor(sr);
    procReed.port.onmessage?.({
      data: {
        type: 'UPDATE',
        exciter: 'reed',
        breathKPa: 3.2,
        embouchureHz: fTubeTarget,
        bellCutoffHz: 1800,
        boreMode: 'reflection',
        reflectionIr: tubeIr.ir,
        isFresh: true,
      },
    });
    const pcmReed = renderSamples(procReed, Math.round(sr * 0.35));
    for (let i = 0; i < pcmReed.length; i++) {
      expect(Number.isFinite(pcmReed[i])).toBe(true);
    }
    const rmsReed = rmsOf(pcmReed, Math.round(sr * 0.14), Math.round(sr * 0.16));
    expect(rmsReed).toBeGreaterThan(0.05);
    const fReedMeas = dominantFrequencyHz(pcmReed, Math.round(sr * 0.14), Math.round(sr * 0.16), sr, 120, 800);
    expect(
      Math.abs(fReedMeas - fTubeTarget) / fTubeTarget,
      `reed reflection mode: measured ${fReedMeas.toFixed(1)} Hz vs target ${fTubeTarget.toFixed(1)} Hz`,
    ).toBeLessThan(0.05);

    // 2. Brass lip coupled to Y-branched horn reflection IR
    const brParams: BranchedHornParams = {
      stemLengthM: 0.16,
      mouthRadiusM: 0.0065,
      junctionRadiusM: 0.011,
      branches: [
        { lengthM: 0.24, entryRadiusM: 0.009, exitRadiusM: 0.036, closedEnd: false },
        { lengthM: 0.34, entryRadiusM: 0.009, exitRadiusM: 0.045, closedEnd: false },
      ],
    };
    const z0Br = characteristicImpedance(brParams.mouthRadiusM);
    const brEval = (w: number) => computeBranchedHornImpedance(w, brParams);
    const brIr = computeReflectionIrFromImpedance(brEval, z0Br, { sampleRate: sr, tapCount: 512 });
    const fBrTarget = extractImpedanceResonancePeaks(brEval, z0Br, false).peaksHz[0] ?? 350;

    const procLip = instantiateWindProcessor(sr);
    procLip.port.onmessage?.({
      data: {
        type: 'UPDATE',
        exciter: 'brass_lip',
        breathKPa: 3.6,
        embouchureHz: fBrTarget,
        bellCutoffHz: 1400,
        boreMode: 'reflection',
        reflectionIr: brIr.ir,
        isFresh: true,
      },
    });
    const pcmLip = renderSamples(procLip, Math.round(sr * 0.35));
    for (let i = 0; i < pcmLip.length; i++) {
      expect(Number.isFinite(pcmLip[i])).toBe(true);
    }
    const rmsLip = rmsOf(pcmLip, Math.round(sr * 0.14), Math.round(sr * 0.16));
    expect(rmsLip).toBeGreaterThan(0.03);
    expect(rmsLip).toBeLessThan(1.0);
  });

  it('stays numerically stable under rapid live reflectionIr updates, malformed IRs, RELEASE, and SILENCE', () => {
    const sr = 48000;
    const z0 = characteristicImpedance(0.0055);
    const irs = [0, 0.5, 1.0, 0.25].map((openAmt) =>
      computeReflectionIrFromImpedance(
        (w) =>
          computeHelmholtzCavityImpedance(w, {
            volumeM3: 100e-6,
            mouthRadiusM: 0.0055,
            exciter: 'flute_jet',
            holes: [{ radiusM: 0.0045, wallM: 0.003, openAmount: openAmt }],
          }),
        z0,
        { sampleRate: sr, tapCount: 512 },
      ).ir,
    );

    const proc = instantiateWindProcessor(sr);
    for (let step = 0; step < 12; step++) {
      proc.port.onmessage?.({
        data: {
          type: 'UPDATE',
          exciter: 'flute_jet',
          breathKPa: 2.4,
          embouchureHz: 560,
          bellCutoffHz: 2400,
          boreMode: 'reflection',
          reflectionIr: irs[step % irs.length],
          isFresh: step === 0,
        },
      });
      const chunk = renderSamples(proc, Math.round(sr * 0.02));
      for (let i = 0; i < chunk.length; i++) {
        expect(Number.isFinite(chunk[i])).toBe(true);
        expect(Math.abs(chunk[i])).toBeLessThanOrEqual(1.0);
      }
    }

    // Inject an intentionally unstable/NaN IR to verify Parseval L2 + NaN guard
    const badIr = new Float32Array(256).fill(5.0);
    badIr[0] = 999;
    badIr[10] = Number.NaN;
    proc.port.onmessage?.({
      data: {
        type: 'UPDATE',
        exciter: 'flute_jet',
        breathKPa: 2.4,
        embouchureHz: 560,
        bellCutoffHz: 2400,
        boreMode: 'reflection',
        reflectionIr: badIr,
        isFresh: false,
      },
    });
    const guarded = renderSamples(proc, Math.round(sr * 0.05));
    for (let i = 0; i < guarded.length; i++) {
      expect(Number.isFinite(guarded[i])).toBe(true);
      expect(Math.abs(guarded[i])).toBeLessThanOrEqual(1.0);
    }

    // RELEASE decays and SILENCE fades cleanly to exact zero (~8 ms de-click ramp)
    proc.port.onmessage?.({ data: { type: 'RELEASE' } });
    const releaseTail = renderSamples(proc, Math.round(sr * 0.2));
    expect(rmsOf(releaseTail, Math.round(sr * 0.15), Math.round(sr * 0.04))).toBeLessThan(0.05);

    proc.port.onmessage?.({ data: { type: 'SILENCE' } });
    renderSamples(proc, 512);
    const silent = renderSamples(proc, 512);
    expect(rmsOf(silent, 0, silent.length)).toBe(0);
  });
});

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { soundboxLyrePreset } from '../src/presets/soundboxLyre';
import { resolveTwoBodyImpact } from '../src/utils/modalAudio';
import { postWorkletPluckTrigger } from '../src/utils/modalAudioWorklet';
import { evaluateTautString } from '../src/utils/stringAcoustics';

interface StringWorkletInstance {
  port: {
    onmessage: ((ev: { data: unknown }) => void) | null;
    postMessage: (msg: unknown) => void;
  };
  process: (inputs: Float32Array[][], outputs: Float32Array[][]) => boolean;
}

function instantiateStringProcessor(sampleRate = 48000): StringWorkletInstance {
  const src = fs.readFileSync(
    path.resolve(__dirname, '../public/bowedStringProcessor.js'),
    'utf8',
  );
  let RegisteredCtor: (new () => StringWorkletInstance) | null = null;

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
    (name: string, ctor: new () => StringWorkletInstance) => {
      if (name === 'physbox-bowed-string') RegisteredCtor = ctor;
    },
  );
  if (!RegisteredCtor) {
    throw new Error('physbox-bowed-string processor did not register');
  }
  return new (RegisteredCtor as new () => StringWorkletInstance)();
}

function renderSamples(proc: StringWorkletInstance, totalSamples: number): Float32Array {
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

function dftMagnitudeAt(
  signal: Float32Array,
  start: number,
  len: number,
  freqHz: number,
  sr: number,
): number {
  let re = 0;
  let im = 0;
  const w = (2 * Math.PI * freqHz) / sr;
  for (let i = 0; i < len; i++) {
    const win = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / Math.max(1, len - 1));
    const s = signal[start + i] * win;
    re += s * Math.cos(w * i);
    im -= s * Math.sin(w * i);
  }
  return Math.hypot(re, im) / Math.max(1, len);
}

function estimatePeakFreq(
  signal: Float32Array,
  start: number,
  len: number,
  minHz: number,
  maxHz: number,
  stepHz: number,
  sr: number,
): { freqHz: number; mag: number } {
  let bestF = minHz;
  let bestMag = -1;
  for (let f = minHz; f <= maxHz; f += stepHz) {
    const mag = dftMagnitudeAt(signal, start, len, f, sr);
    if (mag > bestMag) {
      bestMag = mag;
      bestF = f;
    }
  }
  return { freqHz: bestF, mag: bestMag };
}

function rmsOf(signal: Float32Array, start: number, len: number): number {
  let sumSq = 0;
  for (let i = 0; i < len; i++) {
    const v = signal[start + i];
    sumSq += v * v;
  }
  return Math.sqrt(sumSq / Math.max(1, len));
}

describe('Two-Polarization Plucked String Waveguide (PLUCK mode in bowedStringProcessor.js)', () => {
  it('produces finite, accurately pitched output with fundamental and harmonic energy across guitar/lyre/harp pitches', () => {
    const sr = 48000;
    const cases = [
      { label: 'E2 guitar', pitchHz: 82.41, pluckPos: 0.16 },
      { label: 'C4 lyre', pitchHz: 261.63, pluckPos: 0.18 },
      { label: 'E4 guitar', pitchHz: 329.63, pluckPos: 0.15 },
      { label: 'A4 harp', pitchHz: 440.0, pluckPos: 0.22 },
    ];

    for (const c of cases) {
      const proc = instantiateStringProcessor(sr);
      proc.port.onmessage?.({
        data: {
          type: 'PLUCK',
          pitchHz: c.pitchHz,
          pluckPos: c.pluckPos,
          pluckVelocity: 0.55,
          polarizationAngleRad: 0.62,
          inharmonicityB: 0.00012,
          intrinsicQ: 1200,
          materialBrightness: 0.80,
          bridgeCoupling: 0.85,
          pitchDroopScale: 0,
          actionHeightMm: 4.0,
        },
      });

      const pcm = renderSamples(proc, Math.round(sr * 0.45));
      for (let i = 0; i < pcm.length; i++) {
        expect(Number.isFinite(pcm[i])).toBe(true);
      }

      const winStart = Math.round(sr * 0.02);
      const winLen = Math.round(sr * 0.25);
      const rms = rmsOf(pcm, winStart, winLen);
      expect(rms, `${c.label} RMS`).toBeGreaterThan(0.015);
      expect(rms, `${c.label} RMS bounded`).toBeLessThan(0.95);

      const peak = estimatePeakFreq(
        pcm,
        winStart,
        winLen,
        c.pitchHz * 0.94,
        c.pitchHz * 1.06,
        c.pitchHz * 0.002,
        sr,
      );
      const errRatio = Math.abs(peak.freqHz - c.pitchHz) / c.pitchHz;
      expect(
        errRatio,
        `${c.label}: measured ${peak.freqHz.toFixed(2)} Hz vs target ${c.pitchHz} Hz`,
      ).toBeLessThan(0.015);

      const h2 = dftMagnitudeAt(pcm, winStart, winLen, c.pitchHz * 2, sr);
      const h3 = dftMagnitudeAt(pcm, winStart, winLen, c.pitchHz * 3, sr);
      expect(h2 + h3, `${c.label} upper harmonics`).toBeGreaterThan(peak.mag * 0.15);
    }
  });

  it('exhibits spatial pluck-position comb filtering (midpoint pluck suppresses even harmonics vs bridge pluck)', () => {
    const sr = 48000;
    const f0 = 220.0;

    const renderAtPos = (pluckPos: number) => {
      const proc = instantiateStringProcessor(sr);
      proc.port.onmessage?.({
        data: {
          type: 'PLUCK',
          pitchHz: f0,
          pluckPos,
          pluckVelocity: 0.5,
          polarizationAngleRad: 0.5,
          inharmonicityB: 0.00005,
          intrinsicQ: 1200,
          materialBrightness: 0.82,
          bridgeCoupling: 0.8,
          pitchDroopScale: 0,
          actionHeightMm: 5.0,
        },
      });
      return renderSamples(proc, Math.round(sr * 0.22));
    };

    const bridgePcm = renderAtPos(0.15);
    const midPcm = renderAtPos(0.50);
    const start = Math.round(sr * 0.015);
    const len = Math.round(sr * 0.18);

    const h1Bridge = dftMagnitudeAt(bridgePcm, start, len, f0, sr);
    const h2Bridge = dftMagnitudeAt(bridgePcm, start, len, f0 * 2, sr);
    const h1Mid = dftMagnitudeAt(midPcm, start, len, f0, sr);
    const h2Mid = dftMagnitudeAt(midPcm, start, len, f0 * 2, sr);

    const evenRatioBridge = h2Bridge / Math.max(1e-9, h1Bridge);
    const evenRatioMid = h2Mid / Math.max(1e-9, h1Mid);
    expect(evenRatioMid).toBeLessThan(evenRatioBridge * 0.30);
  });

  it('exhibits genuine two-stage decay (fast vertical soundboard transfer followed by slower horizontal tail)', () => {
    const sr = 48000;
    const proc = instantiateStringProcessor(sr);
    proc.port.onmessage?.({
      data: {
        type: 'PLUCK',
        pitchHz: 261.63,
        pluckPos: 0.18,
        pluckVelocity: 0.65,
        polarizationAngleRad: 0.48, // strong vertical + moderate horizontal component
        inharmonicityB: 0.00012,
        intrinsicQ: 1400,
        materialBrightness: 0.78,
        bridgeCoupling: 0.92,
        pitchDroopScale: 0,
        actionHeightMm: 5.0,
      },
    });

    const pcm = renderSamples(proc, Math.round(sr * 1.25));

    // Measure RMS in 4 spaced windows to compute early vs late decay rates (dB/s)
    const r0 = rmsOf(pcm, Math.round(sr * 0.02), Math.round(sr * 0.06));
    const r1 = rmsOf(pcm, Math.round(sr * 0.22), Math.round(sr * 0.06));
    const r2 = rmsOf(pcm, Math.round(sr * 0.65), Math.round(sr * 0.08));
    const r3 = rmsOf(pcm, Math.round(sr * 1.10), Math.round(sr * 0.08));

    expect(r0).toBeGreaterThan(r1);
    expect(r1).toBeGreaterThan(r2);
    expect(r2).toBeGreaterThan(r3);
    expect(r3).toBeGreaterThan(1e-4);

    const earlyDecayDbPerSec = (20 * Math.log10(r0 / r1)) / 0.20;
    const lateDecayDbPerSec = (20 * Math.log10(r2 / r3)) / 0.45;

    // Early decay (dominated by fast vertical polarization) must be steeper than late tail (horizontal polarization)
    expect(earlyDecayDbPerSec).toBeGreaterThan(lateDecayDbPerSec * 1.45);
  });

  it('models Kirchhoff-Carrier tension pitch droop (initial pitch sharper at high velocity and relaxes in the tail)', () => {
    const sr = 48000;
    const f0 = 220.0;

    const renderVel = (vel: number) => {
      const proc = instantiateStringProcessor(sr);
      proc.port.onmessage?.({
        data: {
          type: 'PLUCK',
          pitchHz: f0,
          pluckPos: 0.18,
          pluckVelocity: vel,
          polarizationAngleRad: 0.55,
          inharmonicityB: 0.0001,
          intrinsicQ: 1200,
          materialBrightness: 0.80,
          bridgeCoupling: 0.85,
          pitchDroopScale: 1.5,
          actionHeightMm: 6.0,
        },
      });
      return renderSamples(proc, Math.round(sr * 0.70));
    };

    const softPcm = renderVel(0.18);
    const hardPcm = renderVel(1.25);

    // Measure early attack pitch (0.01..0.11 s) and late tail pitch (0.42..0.64 s)
    const softAttack = estimatePeakFreq(softPcm, Math.round(sr * 0.01), Math.round(sr * 0.10), f0 * 0.96, f0 * 1.12, 0.25, sr);
    const hardAttack = estimatePeakFreq(hardPcm, Math.round(sr * 0.01), Math.round(sr * 0.10), f0 * 0.96, f0 * 1.12, 0.25, sr);
    const hardTail = estimatePeakFreq(hardPcm, Math.round(sr * 0.42), Math.round(sr * 0.22), f0 * 0.96, f0 * 1.12, 0.25, sr);

    // High-velocity attack must be noticeably sharper than both low-velocity attack and its own relaxed tail
    expect(hardAttack.freqHz).toBeGreaterThan(softAttack.freqHz + 2.0);
    expect(hardAttack.freqHz).toBeGreaterThan(hardTail.freqHz + 2.0);
    // Late tail should have relaxed back close to nominal f0
    expect(Math.abs(hardTail.freqHz - f0) / f0).toBeLessThan(0.015);
  });

  it('generates physical unilateral fretboard buzz upper harmonics on low action + high pluck velocity', () => {
    const sr = 48000;
    const f0 = 146.83; // D3

    const renderAction = (actionHeightMm: number, pluckVelocity: number) => {
      const proc = instantiateStringProcessor(sr);
      proc.port.onmessage?.({
        data: {
          type: 'PLUCK',
          pitchHz: f0,
          pluckPos: 0.22,
          pluckVelocity,
          polarizationAngleRad: 0.25, // strong vertical motion toward fretboard
          inharmonicityB: 0.00012,
          intrinsicQ: 1200,
          materialBrightness: 0.75,
          bridgeCoupling: 0.80,
          pitchDroopScale: 0,
          actionHeightMm,
        },
      });
      return renderSamples(proc, Math.round(sr * 0.30));
    };

    const cleanPcm = renderAction(5.5, 1.15);
    const buzzPcm = renderAction(0.45, 1.15);
    const softLowActionPcm = renderAction(0.80, 0.12);
    const softHighActionPcm = renderAction(5.5, 0.12);

    for (let i = 0; i < buzzPcm.length; i++) {
      expect(Number.isFinite(buzzPcm[i])).toBe(true);
    }

    const start = Math.round(sr * 0.01);
    const len = Math.round(sr * 0.16);

    const upperBandRatio = (pcm: Float32Array) => {
      const f1 = dftMagnitudeAt(pcm, start, len, f0, sr);
      let upper = 0;
      for (let h = 6; h <= 16; h++) {
        upper += dftMagnitudeAt(pcm, start, len, f0 * h, sr);
      }
      return upper / Math.max(1e-9, f1);
    };

    const cleanRatio = upperBandRatio(cleanPcm);
    const buzzRatio = upperBandRatio(buzzPcm);
    expect(buzzRatio).toBeGreaterThan(cleanRatio * 1.35);

    // At very soft pluck velocity, string displacement stays above fretboard -> no buzz difference
    const softLowRatio = upperBandRatio(softLowActionPcm);
    const softHighRatio = upperBandRatio(softHighActionPcm);
    expect(Math.abs(softLowRatio - softHighRatio)).toBeLessThan(0.05);
  });

  it('wires plucked waveguide metadata through evaluateTautString, resolveTwoBodyImpact, and falls back cleanly when AudioWorklet is absent', () => {
    const lyre = soundboxLyrePreset.nodes[0];
    const c4String = lyre.children.find((c) => !!c.acousticString)!;
    expect(c4String).toBeDefined();

    const strEval = evaluateTautString(c4String, soundboxLyrePreset.nodes, {
      impulseNs: 0.65,
    })!;
    expect(strEval.profile.pluckWaveguide).toBeDefined();
    expect(strEval.profile.pluckWaveguide!.pitchHz).toBeCloseTo(strEval.fundamentalHz, 1);
    expect(strEval.profile.pluckWaveguide!.bridgeCoupling).toBeGreaterThan(0.8);
    expect(strEval.profile.pluckWaveguide!.pitchDroopFrac).toBeGreaterThan(0);
    expect(strEval.profile.pluckWaveguide!.actionHeightMm).toBeGreaterThan(0);

    const twoBody = resolveTwoBodyImpact(strEval.profile, c4String, {
      impulseNs: 0.65,
      isPluck: true,
      sceneNodes: soundboxLyrePreset.nodes,
    });
    expect(twoBody.pluckWaveguide).toBeDefined();
    expect(twoBody.pluckWaveguide!.pitchHz).toBeCloseTo(strEval.fundamentalHz, 1);

    // Without AudioWorkletNode in Node, postWorkletPluckTrigger returns false so modal fallback runs
    const mockCtx = { sampleRate: 48000, currentTime: 0 } as unknown as AudioContext;
    const handled = postWorkletPluckTrigger(mockCtx, {
      id: c4String.id,
      pitchHz: strEval.fundamentalHz,
      amplitude: 0.4,
      pluckPos: 0.18,
      pluckVelocity: 0.6,
    });
    expect(handled).toBe(false);
  });
});

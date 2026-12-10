import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { bowedCelloPreset } from '../src/presets/bowedCello';
import { soundboxLyrePreset } from '../src/presets/soundboxLyre';
import {
  clearBridgeAdmittanceCache,
  extractBridgeAdmittance,
  MAX_BRIDGE_ADMITTANCE_MODES,
  MAX_SINGLE_MODE_ADMITTANCE_GAIN,
  MAX_TOTAL_BRIDGE_ADMITTANCE_GAIN,
  packBridgeModes,
  scaleBridgeModesForString,
} from '../src/utils/acoustics/bridgeAdmittance';
import type { VibroAcousticIRResult } from '../src/utils/solidAcoustics3D';
import {
  clearCoupledSoundboxCache,
  evaluateTautString,
  solveBowedStringVoice,
} from '../src/utils/stringAcoustics';

interface StringWorkletInstance {
  port: {
    onmessage: ((ev: { data: unknown }) => void) | null;
    postMessage: (msg: unknown) => void;
  };
  process: (inputs: Float32Array[][], outputs: Float32Array[][]) => boolean;
}

/**
 * Loads `public/bowedStringProcessor.js` into an isolated AudioWorkletGlobalScope
 * and returns a factory that creates multiple voices sharing that scope's bridge bus.
 */
function createWorkletScope(sampleRate = 48000): () => StringWorkletInstance {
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
  const Ctor = RegisteredCtor;
  return () => new Ctor();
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

function renderInterleaved(
  procs: StringWorkletInstance[],
  totalSamples: number,
): Float32Array[] {
  const outs = procs.map(() => new Float32Array(totalSamples));
  const blocks = procs.map(() => new Float32Array(128));
  let offset = 0;
  while (offset < totalSamples) {
    const n = Math.min(128, totalSamples - offset);
    for (let p = 0; p < procs.length; p++) {
      blocks[p].fill(0);
      procs[p].process([], [[blocks[p]]]);
      outs[p].set(blocks[p].subarray(0, n), offset);
    }
    offset += n;
  }
  return outs;
}

function rmsOf(signal: Float32Array, start: number, len: number): number {
  let sumSq = 0;
  for (let i = 0; i < len; i++) {
    const v = signal[start + i];
    sumSq += v * v;
  }
  return Math.sqrt(sumSq / Math.max(1, len));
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

/** Synthesizes a multi-mode damped soundbox IR with known physical resonance peaks. */
function makeSyntheticSoundboxIr(
  modes: Array<{ freqHz: number; q: number; amp: number }>,
  sampleRate = 48000,
  durationSec = 0.25,
  signature = 'synthetic-cello-ir-v1',
): VibroAcousticIRResult {
  const len = Math.round(sampleRate * durationSec);
  const ir = new Float32Array(len);
  for (const m of modes) {
    const w = (2 * Math.PI * m.freqHz) / sampleRate;
    const decayPerSample = Math.exp((-Math.PI * m.freqHz) / (m.q * sampleRate));
    let env = m.amp;
    for (let n = 0; n < len; n++) {
      ir[n] += env * Math.sin(w * n);
      env *= decayPerSample;
    }
  }
  return {
    signature,
    sampleRate,
    ir,
    rawRmsPa: 0.12,
    radiationGain: 1.15,
    isHighRes: true,
  };
}

describe('Bridge Admittance Extraction (src/utils/acoustics/bridgeAdmittance.ts)', () => {
  it('extracts accurate resonance peaks, Q factors, and strictly passive gains from a synthetic soundbox IR', () => {
    clearBridgeAdmittanceCache();
    const planted = [
      { freqHz: 105, q: 10, amp: 0.90 },   // A0 Helmholtz
      { freqHz: 192, q: 16, amp: 1.00 },   // B1- main top-plate (wolf candidate)
      { freqHz: 268, q: 14, amp: 0.78 },   // B1+ body mode
      { freqHz: 435, q: 15, amp: 0.55 },   // upper plate mode
      { freqHz: 690, q: 12, amp: 0.42 },   // mid-body mode
      { freqHz: 1120, q: 11, amp: 0.32 },  // upper bout mode
      { freqHz: 2250, q: 7, amp: 0.48 },   // bridge hill
    ];
    const ir = makeSyntheticSoundboxIr(planted);

    const profile = extractBridgeAdmittance(ir, {
      bodyId: 'cello_body',
      soundbox: {
        hostNodeId: 'cello_body',
        hasHollowCavity: true,
        topPlateThicknessMm: 3.8,
        helmholtzHz: 105,
        helmholtzQ: 10,
        topPlateHz: 192,
        bodyModeHz: 268,
        radiationGain: 1.18,
      },
      hostMaterial: { density: 440, modulusGPa: 10.5 },
      waveImpedanceZ0: 0.34,
      bridgeCoupling: 1.0,
      maxModes: 10,
    });

    expect(profile.bodyId).toBe('cello_body');
    expect(profile.modes.length).toBeGreaterThanOrEqual(6);
    expect(profile.modes.length).toBeLessThanOrEqual(MAX_BRIDGE_ADMITTANCE_MODES);
    expect(profile.totalAdmittanceGain).toBeGreaterThan(0.01);
    expect(profile.totalAdmittanceGain).toBeLessThanOrEqual(MAX_TOTAL_BRIDGE_ADMITTANCE_GAIN + 1e-5);

    // Every mode must be finite and strictly within passivity bounds
    let sumG = 0;
    for (const m of profile.modes) {
      expect(Number.isFinite(m.freqHz)).toBe(true);
      expect(Number.isFinite(m.q)).toBe(true);
      expect(Number.isFinite(m.admittanceGain)).toBe(true);
      expect(m.admittanceGain).toBeGreaterThan(0);
      expect(m.admittanceGain).toBeLessThanOrEqual(MAX_SINGLE_MODE_ADMITTANCE_GAIN + 1e-6);
      expect(m.q).toBeGreaterThanOrEqual(2.5);
      expect(m.q).toBeLessThanOrEqual(45);
      sumG += m.admittanceGain;
    }
    expect(sumG).toBeLessThan(0.35);

    // Verify dominant planted peaks (A0 105 Hz, B1- 192 Hz, B1+ 268 Hz) were accurately picked
    for (const targetHz of [105, 192, 268]) {
      const closest = profile.modes.reduce((best, cur) =>
        Math.abs(cur.freqHz - targetHz) < Math.abs(best.freqHz - targetHz) ? cur : best,
      );
      expect(
        Math.abs(closest.freqHz - targetHz),
        `Expected peak near ${targetHz} Hz, closest was ${closest.freqHz} Hz`,
      ).toBeLessThan(8);
    }

    // Caching returns exact same profile object for identical signature
    const cached = extractBridgeAdmittance(ir, {
      bodyId: 'cello_body',
      soundbox: {
        hostNodeId: 'cello_body',
        hasHollowCavity: true,
        topPlateThicknessMm: 3.8,
        helmholtzHz: 105,
        helmholtzQ: 10,
        topPlateHz: 192,
        bodyModeHz: 268,
        radiationGain: 1.18,
      },
      hostMaterial: { density: 440, modulusGPa: 10.5 },
      waveImpedanceZ0: 0.34,
      bridgeCoupling: 1.0,
      maxModes: 10,
    });
    expect(cached).toBe(profile);

    // Heavier string (higher Z0) couples more strongly than a lighter string, while remaining passive
    const heavyModes = scaleBridgeModesForString(profile, 0.45, 1.0);
    const lightModes = scaleBridgeModesForString(profile, 0.14, 1.0);
    const heavySum = heavyModes.reduce((s, m) => s + m.admittanceGain, 0);
    const lightSum = lightModes.reduce((s, m) => s + m.admittanceGain, 0);
    expect(heavySum).toBeGreaterThan(lightSum);
    expect(heavySum).toBeLessThanOrEqual(MAX_TOTAL_BRIDGE_ADMITTANCE_GAIN + 1e-5);

    // Packing produces exact triplets
    const packed = packBridgeModes(heavyModes);
    expect(packed.length).toBe(heavyModes.length * 3);
    expect(packed[0]).toBeCloseTo(heavyModes[0].freqHz, 3);
  });

  it('integrates bridgeAdmittance and bridgeModes into evaluateTautString and solveBowedStringVoice on real presets', () => {
    clearCoupledSoundboxCache();

    // 1. Soundbox Lyre (plucked strings)
    const lyre = soundboxLyrePreset;
    const lyreHost = lyre.nodes.find((n) => (n.children ?? []).some((c) => !!c.acousticString));
    const lyreString = lyreHost?.children?.find((c) => !!c.acousticString);
    expect(lyreString).toBeDefined();

    const lyreEval = evaluateTautString(lyreString!, lyre.nodes);
    expect(lyreEval).not.toBeNull();
    expect(lyreEval!.bridgeModes && lyreEval!.bridgeModes.length).toBeGreaterThan(0);
    expect(lyreEval!.bridgeBodyId).toBe(lyreHost!.id);
    const lyreSumG = lyreEval!.bridgeModes!.reduce((s, m) => s + m.admittanceGain, 0);
    expect(lyreSumG).toBeGreaterThan(0.002);
    expect(lyreSumG).toBeLessThan(0.35);

    // 2. Bowed Cello (bowed strings)
    const cello = bowedCelloPreset;
    const celloHost = cello.nodes.find((n) => (n.children ?? []).some((c) => !!c.acousticString));
    const celloString = celloHost?.children?.find((c) => !!c.acousticString);
    expect(celloString).toBeDefined();

    const bowedVoice = solveBowedStringVoice({
      node: celloString!,
      sceneNodes: cello.nodes,
      bowVelocityMps: 0.30,
      bowForceN: 0.65,
      bowBeta: 0.12,
    });
    expect(bowedVoice.active).toBe(true);
    expect(bowedVoice.bridgeModes && bowedVoice.bridgeModes.length).toBeGreaterThan(0);
    expect(bowedVoice.bridgeBodyId).toBe(celloHost!.id);
    const celloSumG = bowedVoice.bridgeModes!.reduce((s, m) => s + m.admittanceGain, 0);
    expect(celloSumG).toBeGreaterThan(0.002);
    expect(celloSumG).toBeLessThan(0.35);
  });
});

describe('Two-Way Bridge Admittance Coupling in bowedStringProcessor.js', () => {
  it('produces faster energy-transfer decay when string fundamental matches a strong bridge resonance vs rigid or off-resonance bridge', () => {
    const sr = 48000;
    const f0 = 185.0;

    const pluckWithModes = (bridgeModes?: Array<{ freqHz: number; q: number; admittanceGain: number }>) => {
      const makeProc = createWorkletScope(sr);
      const proc = makeProc();
      proc.port.onmessage?.({
        data: {
          type: 'PLUCK',
          pitchHz: f0,
          pluckPos: 0.18,
          pluckVelocity: 0.60,
          polarizationAngleRad: 0.15, // strongly vertical (coupled to soundboard)
          inharmonicityB: 0.00008,
          intrinsicQ: 1400,
          materialBrightness: 0.78,
          bridgeCoupling: 0.90,
          pitchDroopScale: 0,
          actionHeightMm: 6.0,
          ...(bridgeModes ? { bridgeModes } : {}),
        },
      });
      return renderSamples(proc, Math.round(sr * 0.55));
    };

    const rigidPcm = pluckWithModes(undefined);
    const matchedPcm = pluckWithModes([{ freqHz: f0, q: 16, admittanceGain: 0.12 }]);
    const offResPcm = pluckWithModes([{ freqHz: 520.0, q: 16, admittanceGain: 0.12 }]);

    const earlyStart = Math.round(sr * 0.015);
    const earlyLen = Math.round(sr * 0.04);
    const lateStart = Math.round(sr * 0.25);
    const lateLen = Math.round(sr * 0.12);

    const rigidF1Late = dftMagnitudeAt(rigidPcm, lateStart, lateLen, f0, sr);
    const matchedF1Late = dftMagnitudeAt(matchedPcm, lateStart, lateLen, f0, sr);
    const offResF1Late = dftMagnitudeAt(offResPcm, lateStart, lateLen, f0, sr);

    const matchedEarly = rmsOf(matchedPcm, earlyStart, earlyLen);
    expect(matchedEarly).toBeGreaterThan(0.02);

    // Matching the bridge resonance drains fundamental energy into the soundboard much faster
    expect(matchedF1Late).toBeLessThan(rigidF1Late * 0.45);
    expect(matchedF1Late).toBeLessThan(offResF1Late * 0.55);
  });

  it('transfers sympathetic energy across two strings sharing a bodyId with resonant harmonic selectivity', () => {
    const sr = 48000;
    const makeProc = createWorkletScope(sr);

    const bridgeModes = [
      { freqHz: 220, q: 10, admittanceGain: 0.11 },
      { freqHz: 440, q: 12, admittanceGain: 0.08 },
    ];

    const voiceExciter = makeProc();
    const voiceResonant = makeProc();  // unison 220 Hz on same soundbox
    const voiceDetuned = makeProc();   // tritone 311.13 Hz on same soundbox
    const voiceIsolated = makeProc();  // unison 220 Hz on a DIFFERENT soundbox

    // Configure open sympathetic strings (not plucked directly!)
    voiceResonant.port.onmessage?.({
      data: {
        type: 'SET_BRIDGE_MODES',
        pitchHz: 220.0,
        bridgeCoupling: 0.92,
        intrinsicQ: 1400,
        bodyId: 'shared_soundbox',
        bridgeModes,
      },
    });
    voiceDetuned.port.onmessage?.({
      data: {
        type: 'SET_BRIDGE_MODES',
        pitchHz: 311.13,
        bridgeCoupling: 0.92,
        intrinsicQ: 1400,
        bodyId: 'shared_soundbox',
        bridgeModes,
      },
    });
    voiceIsolated.port.onmessage?.({
      data: {
        type: 'SET_BRIDGE_MODES',
        pitchHz: 220.0,
        bridgeCoupling: 0.92,
        intrinsicQ: 1400,
        bodyId: 'other_soundbox',
        bridgeModes,
      },
    });

    // Pluck only voiceExciter on 'shared_soundbox'
    voiceExciter.port.onmessage?.({
      data: {
        type: 'PLUCK',
        pitchHz: 220.0,
        pluckPos: 0.18,
        pluckVelocity: 0.70,
        polarizationAngleRad: 0.25,
        inharmonicityB: 0.00005,
        intrinsicQ: 1400,
        materialBrightness: 0.80,
        bridgeCoupling: 0.92,
        pitchDroopScale: 0,
        actionHeightMm: 6.0,
        bodyId: 'shared_soundbox',
        bridgeModes,
      },
    });

    const [exciterPcm, resonantPcm, detunedPcm, isolatedPcm] = renderInterleaved(
      [voiceExciter, voiceResonant, voiceDetuned, voiceIsolated],
      Math.round(sr * 0.40),
    );

    const winStart = Math.round(sr * 0.05);
    const winLen = Math.round(sr * 0.28);
    const exciterRms = rmsOf(exciterPcm, winStart, winLen);
    const resonantRms = rmsOf(resonantPcm, winStart, winLen);
    const detunedRms = rmsOf(detunedPcm, winStart, winLen);
    const isolatedRms = rmsOf(isolatedPcm, winStart, winLen);

    expect(exciterRms).toBeGreaterThan(0.02);
    // Resonant sibling string on the same bridge rings audibly at 220 Hz
    expect(resonantRms).toBeGreaterThan(0.0005);
    expect(resonantRms).toBeLessThan(exciterRms);
    // Harmonic selectivity: unison string resonates significantly stronger than non-harmonic tritone
    expect(resonantRms).toBeGreaterThan(detunedRms * 2.5);
    // Separate soundbox bodyId receives exact zero energy
    expect(isolatedRms).toBe(0);

    // Verify spectral peak of sympathetic string is at 220 Hz
    const sympAt220 = dftMagnitudeAt(resonantPcm, winStart, winLen, 220, sr);
    const sympAt170 = dftMagnitudeAt(resonantPcm, winStart, winLen, 170, sr);
    expect(sympAt220).toBeGreaterThan(sympAt170 * 4);
  });

  it('remains unconditionally stable over >1 second under extreme/adversarial bridgeModes in both BOW and PLUCK modes and silences cleanly', () => {
    const sr = 48000;
    const makeProc = createWorkletScope(sr);

    // Adversarial oversized gains (>10x passive limit) + NaN/Infinity entries
    const adversarialModes = [
      { freqHz: 98, q: 35, admittanceGain: 2.5 },
      { freqHz: 147, q: 40, admittanceGain: 1.8 },
      { freqHz: 196, q: 30, admittanceGain: 1.5 },
      { freqHz: 294, q: 25, admittanceGain: 1.2 },
      { freqHz: 440, q: 20, admittanceGain: 1.1 },
      { freqHz: 660, q: 18, admittanceGain: 0.9 },
      { freqHz: 980, q: 15, admittanceGain: 0.8 },
      { freqHz: 1450, q: 12, admittanceGain: 0.7 },
      { freqHz: 2100, q: 10, admittanceGain: 0.6 },
      { freqHz: 3200, q: 8, admittanceGain: 0.5 },
      { freqHz: Number.NaN, q: 10, admittanceGain: 0.2 },
      { freqHz: 4500, q: Number.POSITIVE_INFINITY, admittanceGain: 0.3 },
    ];

    // 1. Bowed mode for 1.1 seconds
    const bowProc = makeProc();
    bowProc.port.onmessage?.({
      data: {
        type: 'UPDATE',
        pitchHz: 146.83,
        bowBeta: 0.12,
        bowVelocityMps: 0.32,
        bowForceN: 0.55,
        waveImpedanceZ0: 0.28,
        inharmonicityB: 0.00015,
        bridgeCoupling: 1.0,
        bodyId: 'stress_body',
        bridgeModes: adversarialModes,
        isFresh: true,
      },
    });
    const bowPcm = renderSamples(bowProc, Math.round(sr * 1.1));
    let maxBowAbs = 0;
    for (let i = 0; i < bowPcm.length; i++) {
      expect(Number.isFinite(bowPcm[i])).toBe(true);
      const a = Math.abs(bowPcm[i]);
      if (a > maxBowAbs) maxBowAbs = a;
    }
    expect(maxBowAbs).toBeGreaterThan(0.02);
    expect(maxBowAbs).toBeLessThanOrEqual(1.0);

    // SILENCE fades cleanly to exact zero
    bowProc.port.onmessage?.({ data: { type: 'SILENCE' } });
    renderSamples(bowProc, 512);
    const bowSilent = renderSamples(bowProc, 512);
    expect(rmsOf(bowSilent, 0, bowSilent.length)).toBe(0);

    // 2. Plucked mode using packed Float32Array bridgeModes for 1.1 seconds
    const pluckProc = makeProc();
    const packed = packBridgeModes([
      { freqHz: 110, q: 25, admittanceGain: 0.12, mobilityMPerNs: 0.4 },
      { freqHz: 220, q: 22, admittanceGain: 0.10, mobilityMPerNs: 0.3 },
      { freqHz: 330, q: 18, admittanceGain: 0.08, mobilityMPerNs: 0.2 },
    ]);
    pluckProc.port.onmessage?.({
      data: {
        type: 'PLUCK',
        pitchHz: 220.0,
        pluckPos: 0.18,
        pluckVelocity: 0.85,
        polarizationAngleRad: 0.5,
        inharmonicityB: 0.00012,
        intrinsicQ: 1400,
        materialBrightness: 0.82,
        bridgeCoupling: 1.0,
        bodyId: 'stress_body',
        bridgeModes: packed,
      },
    });
    const pluckPcm = renderSamples(pluckProc, Math.round(sr * 1.1));
    let maxPluckAbs = 0;
    for (let i = 0; i < pluckPcm.length; i++) {
      expect(Number.isFinite(pluckPcm[i])).toBe(true);
      const a = Math.abs(pluckPcm[i]);
      if (a > maxPluckAbs) maxPluckAbs = a;
    }
    expect(maxPluckAbs).toBeGreaterThan(0.02);
    expect(maxPluckAbs).toBeLessThanOrEqual(1.0);
    // Late energy must decay below early energy (strictly passive, no self-oscillation!)
    const earlyPluckRms = rmsOf(pluckPcm, Math.round(sr * 0.02), Math.round(sr * 0.08));
    const latePluckRms = rmsOf(pluckPcm, Math.round(sr * 0.90), Math.round(sr * 0.15));
    expect(latePluckRms).toBeLessThan(earlyPluckRms * 0.5);

    // SILENCE fades cleanly to exact zero
    pluckProc.port.onmessage?.({ data: { type: 'SILENCE' } });
    renderSamples(pluckProc, 512);
    const pluckSilent = renderSamples(pluckProc, 512);
    expect(rmsOf(pluckSilent, 0, pluckSilent.length)).toBe(0);
  });
});

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { windInstrumentsPreset } from '../src/presets/windInstruments';
import type { SceneNode } from '../src/types/scene';
import {
  computeGeometricBrassiness,
  extractBoreWaveguide,
} from '../src/utils/windAcoustics';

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

function dftMagAt(signal: Float32Array, start: number, len: number, sr: number, freqHz: number): number {
  let re = 0;
  let im = 0;
  const w = (2 * Math.PI * freqHz) / sr;
  for (let i = 0; i < len; i++) {
    const win = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (len - 1));
    const s = signal[start + i] * win;
    re += s * Math.cos(w * i);
    im -= s * Math.sin(w * i);
  }
  return Math.hypot(re, im);
}

function dominantFrequencyHz(
  signal: Float32Array,
  start: number,
  len: number,
  sr: number,
  fMin: number,
  fMax: number,
): number {
  let bestF = fMin;
  let bestMag = -1;
  const coarseStep = Math.max(2, (fMax - fMin) / 140);
  for (let f = fMin; f <= fMax; f += coarseStep) {
    const mag = dftMagAt(signal, start, len, sr, f);
    if (mag > bestMag) {
      bestMag = mag;
      bestF = f;
    }
  }
  const lo = Math.max(fMin, bestF - coarseStep);
  const hi = Math.min(fMax, bestF + coarseStep);
  for (let f = lo; f <= hi; f += 0.5) {
    const mag = dftMagAt(signal, start, len, sr, f);
    if (mag > bestMag) {
      bestMag = mag;
      bestF = f;
    }
  }
  return bestF;
}

function measureHarmonicStats(
  signal: Float32Array,
  start: number,
  len: number,
  sr: number,
  f0: number,
  maxHarmonic = 12,
): {
  harmonics: number[];
  spectralCentroidHz: number;
  upperHarmonicEnergyRatio: number;
  evenUpperEnergy: number;
  oddUpperEnergy: number;
} {
  const harmonics: number[] = [];
  let weightedFreqSum = 0;
  let totalEnergy = 0;
  let upperEnergy = 0;
  let evenUpperEnergy = 0;
  let oddUpperEnergy = 0;

  for (let h = 1; h <= maxHarmonic; h++) {
    const fh = h * f0;
    if (fh >= sr * 0.45) break;
    const mag = dftMagAt(signal, start, len, sr, fh);
    const e = mag * mag;
    harmonics.push(mag);
    weightedFreqSum += fh * e;
    totalEnergy += e;
    if (h >= 3) {
      upperEnergy += e;
    }
    if (h >= 2) {
      if (h % 2 === 0) evenUpperEnergy += e;
      else oddUpperEnergy += e;
    }
  }

  return {
    harmonics,
    spectralCentroidHz: totalEnergy > 1e-18 ? weightedFreqSum / totalEnergy : 0,
    upperHarmonicEnergyRatio: totalEnergy > 1e-18 ? upperEnergy / totalEnergy : 0,
    evenUpperEnergy,
    oddUpperEnergy,
  };
}

function makeBrassNode(
  id: string,
  opts: {
    exciter?: 'brass_lip' | 'reed' | 'flute_jet';
    boreLengthM: number;
    mouthRadiusM: number;
    bellRadiusM: number;
    flareExponent: number;
  },
): SceneNode {
  return {
    id,
    name: id,
    type: 'body',
    pos: [0, 0, 0],
    windInstrument: {
      exciter: opts.exciter ?? 'brass_lip',
      breathKPa: 3.0,
      embouchureHz: 349,
      boreLengthM: opts.boreLengthM,
      mouthRadiusM: opts.mouthRadiusM,
      bellRadiusM: opts.bellRadiusM,
      flareExponent: opts.flareExponent,
    },
    geoms: [
      {
        type: 'cylinder',
        size: [opts.mouthRadiusM, opts.boreLengthM * 0.5],
        pos: [0, 0, 0],
      },
    ],
  };
}

describe('Nonlinear Brass Shock-Steepening (Item 9 — Fortissimo Brassy Blare)', () => {
  describe('Bake-time geometric brassiness parameter B = L_eq / L_eff', () => {
    it('computes higher brassiness for narrow cylindrical/trumpet bores than wide conical/flugelhorn bores', () => {
      const cylindricalTrombone = makeBrassNode('cyl_trombone', {
        boreLengthM: 2.6,
        mouthRadiusM: 0.006,
        bellRadiusM: 0.012,
        flareExponent: 4.5,
      });
      const trumpet = makeBrassNode('trumpet_bore', {
        boreLengthM: 1.35,
        mouthRadiusM: 0.0058,
        bellRadiusM: 0.062,
        flareExponent: 4.2,
      });
      const flugelhorn = makeBrassNode('conical_flugelhorn', {
        boreLengthM: 1.35,
        mouthRadiusM: 0.006,
        bellRadiusM: 0.075,
        flareExponent: 1.0,
      });

      const boreTrombone = extractBoreWaveguide(cylindricalTrombone);
      const boreTrumpet = extractBoreWaveguide(trumpet);
      const boreFlugel = extractBoreWaveguide(flugelhorn);

      expect(boreTrombone).not.toBeNull();
      expect(boreTrumpet).not.toBeNull();
      expect(boreFlugel).not.toBeNull();

      const bTrombone = boreTrombone!.brassiness!;
      const bTrumpet = boreTrumpet!.brassiness!;
      const bFlugel = boreFlugel!.brassiness!;

      expect(bTrombone).toBeGreaterThan(0.75);
      expect(bTrombone).toBeLessThanOrEqual(1.0);
      expect(bTrumpet).toBeGreaterThan(0.50);
      expect(bTrumpet).toBeLessThan(bTrombone);
      expect(bFlugel).toBeGreaterThan(0.15);
      expect(bFlugel).toBeLessThan(0.45);
      expect(bTrumpet).toBeGreaterThan(bFlugel * 1.8);
    });

    it('returns brassiness = 0 for non-brass wind exciters (reed, flute_jet, flap_valve)', () => {
      const clarinet = makeBrassNode('clarinet_bore', {
        exciter: 'reed',
        boreLengthM: 0.65,
        mouthRadiusM: 0.0075,
        bellRadiusM: 0.025,
        flareExponent: 3.0,
      });
      const flute = makeBrassNode('flute_bore', {
        exciter: 'flute_jet',
        boreLengthM: 0.62,
        mouthRadiusM: 0.0095,
        bellRadiusM: 0.0095,
        flareExponent: 1.0,
      });

      expect(extractBoreWaveguide(clarinet)?.brassiness).toBe(0);
      expect(extractBoreWaveguide(flute)?.brassiness).toBe(0);
      expect(computeGeometricBrassiness([0.006, 0.006, 0.006], 1.2, 1.21, 'flap_valve')).toBe(0);
    });

    it('computes a physical non-zero brassiness for the 3-Valve Brass Cornet preset and 0 for its woodwind siblings', () => {
      const preset = windInstrumentsPreset;
      const cornet = preset.nodes.find((n) => n.id === 'brass_bugle_horn');
      const clarinet = preset.nodes.find((n) => n.windInstrument?.exciter === 'reed');
      const flute = preset.nodes.find((n) => n.windInstrument?.exciter === 'flute_jet');

      expect(cornet).toBeDefined();
      const cornetBore = extractBoreWaveguide(cornet!);
      expect(cornetBore?.brassiness).toBeGreaterThan(0.2);
      expect(cornetBore?.brassiness).toBeLessThanOrEqual(1.0);

      if (clarinet) {
        expect(extractBoreWaveguide(clarinet)?.brassiness).toBe(0);
      }
      if (flute) {
        expect(extractBoreWaveguide(flute)?.brassiness).toBe(0);
      }
    });
  });

  describe('Real-time Burgers weak-shock wave-steepening in WindBoreProcessor', () => {
    const sr = 48000;
    const flaredK = Array.from({ length: 47 }, (_, i) => (i > 34 ? -0.09 : -0.015));

    const runBrass = (breathKPa: number, brassiness: number, totalSamples = 20000) => {
      const proc = instantiateWindProcessor(sr);
      proc.port.onmessage?.({
        data: {
          type: 'UPDATE',
          exciter: 'brass_lip',
          breathKPa,
          embouchureHz: 349,
          bellCutoffHz: 1150,
          mouthRadiusM: 0.006,
          bellRadiusM: 0.062,
          cellCount: 48,
          exactCells: 48.0,
          sampleRate: sr,
          junctionK: flaredK,
          shunts: [],
          brassiness,
          isFresh: true,
        },
      });
      return renderSamples(proc, totalSamples);
    };

    it('enriches upper harmonics and spectral centroid significantly at fortissimo when brassiness > 0 vs brassiness = 0 and vs piano', () => {
      const analysisStart = 10000;
      const analysisLen = 8192;

      const pcmPianoBrassy = runBrass(1.1, 0.78);
      const pcmForteLinear = runBrass(5.5, 0.0);
      const pcmForteBrassy = runBrass(5.5, 0.78);

      const f0Piano = dominantFrequencyHz(pcmPianoBrassy, analysisStart, analysisLen, sr, 240, 460);
      const f0Linear = dominantFrequencyHz(pcmForteLinear, analysisStart, analysisLen, sr, 240, 460);
      const f0Brassy = dominantFrequencyHz(pcmForteBrassy, analysisStart, analysisLen, sr, 240, 460);

      // Pitch is preserved without detuning by the feedforward Burgers stage
      expect(Math.abs(f0Brassy - f0Linear)).toBeLessThan(4.0);

      const statsPiano = measureHarmonicStats(pcmPianoBrassy, analysisStart, analysisLen, sr, f0Piano);
      const statsForteLinear = measureHarmonicStats(pcmForteLinear, analysisStart, analysisLen, sr, f0Linear);
      const statsForteBrassy = measureHarmonicStats(pcmForteBrassy, analysisStart, analysisLen, sr, f0Brassy);

      // Fortissimo with brassiness > 0 must be substantially brighter than linear (brassiness = 0)
      expect(statsForteBrassy.spectralCentroidHz).toBeGreaterThan(statsForteLinear.spectralCentroidHz * 1.25);
      expect(statsForteBrassy.upperHarmonicEnergyRatio).toBeGreaterThan(statsForteLinear.upperHarmonicEnergyRatio * 1.6);

      // Fortissimo brassy must be substantially brighter than piano brassy (nonlinear pressure dependence)
      expect(statsForteBrassy.spectralCentroidHz).toBeGreaterThan(statsPiano.spectralCentroidHz * 1.25);
      expect(statsForteBrassy.upperHarmonicEnergyRatio).toBeGreaterThan(statsPiano.upperHarmonicEnergyRatio * 1.5);

      // Asymmetric shock steepening enriches both even (H2, H4, ...) and odd (H3, H5, ...) upper harmonics
      expect(statsForteBrassy.evenUpperEnergy).toBeGreaterThan(statsForteLinear.evenUpperEnergy * 1.3);
      expect(statsForteBrassy.oddUpperEnergy).toBeGreaterThan(statsForteLinear.oddUpperEnergy * 1.5);
    });

    it('stays strictly bounded, finite, and with minimal DC offset even at extreme fff pressure', () => {
      const pcmExtreme = runBrass(12.0, 1.0, 24000);
      let peak = 0;
      let sum = 0;
      const steadyStart = 8000;
      for (let i = 0; i < pcmExtreme.length; i++) {
        const v = pcmExtreme[i];
        expect(Number.isFinite(v)).toBe(true);
        const av = Math.abs(v);
        if (av > peak) peak = av;
        if (i >= steadyStart) sum += v;
      }
      const dcMean = Math.abs(sum / (pcmExtreme.length - steadyStart));
      expect(peak).toBeGreaterThan(0.1);
      expect(peak).toBeLessThanOrEqual(1.0);
      expect(dcMean).toBeLessThan(0.015);
    });

    it('leaves non-brass exciters (reed, flute_jet) completely unaffected even if brassiness > 0 is sent', () => {
      const runNonBrass = (exciter: 'reed' | 'flute_jet', brassiness: number) => {
        const proc = instantiateWindProcessor(sr);
        proc.port.onmessage?.({
          data: {
            type: 'UPDATE',
            exciter,
            breathKPa: 3.5,
            embouchureHz: exciter === 'reed' ? 260 : 523,
            bellCutoffHz: exciter === 'reed' ? 1500 : 2200,
            mouthRadiusM: 0.008,
            bellRadiusM: 0.02,
            cellCount: 44,
            exactCells: 44.2,
            sampleRate: sr,
            junctionK: new Array<number>(43).fill(0),
            shunts: [],
            brassiness,
            isFresh: true,
          },
        });
        return renderSamples(proc, 8192);
      };

      for (const exc of ['reed', 'flute_jet'] as const) {
        const a = runNonBrass(exc, 0);
        const b = runNonBrass(exc, 0.9);
        let maxDiff = 0;
        for (let i = 0; i < a.length; i++) {
          const d = Math.abs(a[i] - b[i]);
          if (d > maxDiff) maxDiff = d;
        }
        expect(maxDiff).toBe(0);
      }
    });
  });
});

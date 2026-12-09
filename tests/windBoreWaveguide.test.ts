import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { windInstrumentsPreset } from '../src/presets/windInstruments';
import { extractBoreWaveguide, solvePlayableWindVoice } from '../src/utils/windAcoustics';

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

function dominantFrequencyHz(signal: Float32Array, start: number, len: number, sr: number, fMin: number, fMax: number): number {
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
  const coarseStep = Math.max(2, (fMax - fMin) / 160);
  for (let f = fMin; f <= fMax; f += coarseStep) {
    const mag = magAt(f);
    if (mag > bestMag) {
      bestMag = mag;
      bestF = f;
    }
  }
  // Fine 0.5 Hz scan around coarse peak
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

describe('WindBoreProcessor (1D Kelly-Lochbaum bore + 2x-oversampled nonlinear wind/brass exciters)', () => {
  it('self-oscillates cleanly for reed clarinet, brass lip-reed horn, and flute air-jet with finite bounded PCM', () => {
    const sr = 48000;
    const flaredK = Array.from({ length: 47 }, (_, i) => (i > 34 ? -0.09 : -0.015));

    const cases = [
      {
        label: 'cylindrical reed clarinet',
        msg: {
          type: 'UPDATE',
          exciter: 'reed',
          breathKPa: 3.2,
          embouchureHz: 260,
          bellCutoffHz: 1500,
          mouthRadiusM: 0.0075,
          bellRadiusM: 0.024,
          cellCount: 44,
          exactCells: 44.3,
          sampleRate: sr,
          junctionK: new Array<number>(43).fill(0),
          shunts: [],
          isFresh: true,
        },
      },
      {
        label: 'flared brass lip-reed',
        msg: {
          type: 'UPDATE',
          exciter: 'brass_lip',
          breathKPa: 3.8,
          embouchureHz: 349,
          bellCutoffHz: 1150,
          mouthRadiusM: 0.006,
          bellRadiusM: 0.062,
          cellCount: 48,
          exactCells: 48.0,
          sampleRate: sr,
          junctionK: flaredK,
          shunts: [],
          isFresh: true,
        },
      },
      {
        label: 'open flute air-jet',
        msg: {
          type: 'UPDATE',
          exciter: 'flute_jet',
          breathKPa: 2.2,
          embouchureHz: 523,
          bellCutoffHz: 2200,
          mouthRadiusM: 0.0095,
          bellRadiusM: 0.0095,
          cellCount: 42,
          exactCells: 42.5,
          sampleRate: sr,
          junctionK: new Array<number>(41).fill(0),
          shunts: [],
          isFresh: true,
        },
      },
    ];

    for (const c of cases) {
      const proc = instantiateWindProcessor(sr);
      proc.port.onmessage?.({ data: c.msg });
      const pcm = renderSamples(proc, Math.round(sr * 0.35));
      for (let i = 0; i < pcm.length; i++) {
        expect(Number.isFinite(pcm[i])).toBe(true);
      }
      const steadyRms = rmsOf(pcm, Math.round(sr * 0.14), Math.round(sr * 0.16));
      expect(steadyRms, `${c.label} steady RMS`).toBeGreaterThan(0.02);
      expect(steadyRms, `${c.label} bounded RMS`).toBeLessThan(1.0);
    }
  });

  it('raises reed bore pitch when a Keefe tonehole shunt opens, decays on RELEASE, and clears on SILENCE', () => {
    const sr = 48000;
    const baseMsg = {
      type: 'UPDATE',
      exciter: 'reed',
      breathKPa: 3.0,
      embouchureHz: 260,
      bellCutoffHz: 1600,
      mouthRadiusM: 0.0075,
      bellRadiusM: 0.022,
      cellCount: 48,
      exactCells: 48.0,
      sampleRate: sr,
      junctionK: new Array<number>(47).fill(0),
      shunts: [] as { cell: number; coeff: number }[],
      isFresh: true,
    };

    const procClosed = instantiateWindProcessor(sr);
    procClosed.port.onmessage?.({ data: baseMsg });
    const pcmClosed = renderSamples(procClosed, Math.round(sr * 0.32));
    const fClosed = dominantFrequencyHz(pcmClosed, Math.round(sr * 0.12), Math.round(sr * 0.15), sr, 120, 700);

    const procOpen = instantiateWindProcessor(sr);
    procOpen.port.onmessage?.({
      data: {
        ...baseMsg,
        shunts: [{ cell: 26, coeff: -0.68 }],
      },
    });
    const pcmOpen = renderSamples(procOpen, Math.round(sr * 0.32));
    const fOpen = dominantFrequencyHz(pcmOpen, Math.round(sr * 0.12), Math.round(sr * 0.15), sr, 120, 900);

    expect(fOpen, `open tonehole ${fOpen.toFixed(1)} Hz vs closed ${fClosed.toFixed(1)} Hz`).toBeGreaterThan(fClosed * 1.15);

    // RELEASE decays cleanly and SILENCE fades cleanly to exact zero (~8 ms de-click ramp)
    const t0 = performance.now();
    procOpen.port.onmessage?.({ data: { type: 'RELEASE' } });
    const tail = renderSamples(procOpen, Math.round(sr * 0.25));
    const endRms = rmsOf(tail, Math.round(sr * 0.18), Math.round(sr * 0.05));
    const bowRms = rmsOf(pcmOpen, Math.round(sr * 0.14), Math.round(sr * 0.10));
    expect(endRms).toBeLessThan(bowRms * 0.25);

    procOpen.port.onmessage?.({ data: { type: 'SILENCE' } });
    renderSamples(procOpen, 512);
    const silent = renderSamples(procOpen, 512);
    expect(rmsOf(silent, 0, silent.length)).toBe(0);
    expect(performance.now() - t0).toBeLessThan(200);
  });

  it('produces strong audio for the actual windInstrumentsPreset clarinet (closed & keyed) and cornet', () => {
    const sr = 48000;
    const clarinet = windInstrumentsPreset.nodes.find((n) => n.id === 'grenadilla_clarinet')!;
    const cornet = windInstrumentsPreset.nodes.find((n) => n.id === 'brass_bugle_horn')!;

    for (const [label, node, joints, breathKPa, embOverride] of [
      ['clarinet G3 (all closed)', clarinet, {}, 2.9, undefined],
      ['clarinet B3 (keys 3+4 open)', clarinet, { clarinet_key_3: 0.25, clarinet_key_4: 0.25 }, 3.0, undefined],
      ['clarinet D4 (all 4 keys open)', clarinet, { clarinet_key_1: 0.25, clarinet_key_2: 0.25, clarinet_key_3: 0.25, clarinet_key_4: 0.25 }, 3.2, undefined],
      ['cornet G4 (open)', cornet, {}, 3.0, 392],
      ['cornet B4 (valves 1+2)', cornet, { cornet_valve_1: 0.013, cornet_valve_2: 0.013 }, 3.0, 494],
      ['cornet D5 (open, n=3)', cornet, {}, 3.3, 587],
    ] as const) {
      const bore = extractBoreWaveguide(node, joints)!;
      expect(bore, `${label} bore`).not.toBeNull();
      const embHz = embOverride ?? node.windInstrument!.embouchureHz;
      const proc = instantiateWindProcessor(sr);
      proc.port.onmessage?.({
        data: {
          type: 'UPDATE',
          exciter: node.windInstrument!.exciter,
          breathKPa,
          embouchureHz: embHz,
          bellCutoffHz: bore.bellCutoffHz,
          muteFactor: bore.muteFactor ?? 0,
          breachFactor: bore.breachFactor ?? 0,
          mouthRadiusM: bore.mouthRadiusM,
          bellRadiusM: bore.bellRadiusM,
          cellCount: bore.cellCount,
          exactCells: bore.exactCells,
          sampleRate: sr,
          junctionK: bore.junctionK,
          shunts: bore.toneholes
            .filter((th) => th.openAmount > 0.05)
            .map((th) => ({ cell: th.cellIndex, coeff: th.shuntCoeff * th.openAmount })),
          isFresh: true,
        },
      });
      const pcm = renderSamples(proc, Math.round(sr * 0.35));
      const rms = rmsOf(pcm, Math.round(sr * 0.14), Math.round(sr * 0.16));
      const tmmSolved = solvePlayableWindVoice(bore, breathKPa, embHz);
      const measHz = dominantFrequencyHz(pcm, Math.round(sr * 0.14), Math.round(sr * 0.16), sr, 100, 1400);
      if (label.startsWith('clarinet')) {
        const wStart = Math.round(sr * 0.14);
        const wLen = Math.round(sr * 0.16);
        const magAt = (f: number) => {
          let re = 0; let im = 0;
          const w = (2 * Math.PI * f) / sr;
          for (let i = 0; i < wLen; i++) {
            const win = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (wLen - 1));
            re += pcm[wStart + i] * win * Math.cos(w * i);
            im -= pcm[wStart + i] * win * Math.sin(w * i);
          }
          return Math.hypot(re, im) / wLen;
        };
        const h1 = Math.max(1e-9, magAt(measHz));
        const h2Db = 20 * Math.log10(Math.max(1e-9, magAt(measHz * 2)) / h1);
        const h3Db = 20 * Math.log10(Math.max(1e-9, magAt(measHz * 3)) / h1);
        // Authentic cylindrical closed-open clarinet fingerprint: H2 heavily suppressed (< -20 dB) & H3 strongly dominant over H2!
        expect(h2Db, `${label} H2 suppressed`).toBeLessThan(-20);
        expect(h3Db - h2Db, `${label} odd H3 over even H2`).toBeGreaterThan(10);
      }
      expect(rms, `${label} steady concert RMS`).toBeGreaterThan(0.08);
      const pitchErr = Math.abs(measHz - tmmSolved.pitchHz) / tmmSolved.pitchHz;
      expect(
        pitchErr,
        `${label}: measured ${measHz.toFixed(1)} Hz vs TMM ${tmmSolved.pitchHz.toFixed(1)} Hz (rms=${rms.toFixed(3)})`,
      ).toBeLessThan(0.025);
    }
  });
});

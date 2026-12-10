import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

interface BowedWorkletInstance {
  port: {
    onmessage: ((ev: { data: unknown }) => void) | null;
    postMessage: (msg: unknown) => void;
  };
  process: (inputs: Float32Array[][], outputs: Float32Array[][]) => boolean;
}

function instantiateBowedProcessor(sampleRate = 48000): BowedWorkletInstance {
  const src = fs.readFileSync(
    path.resolve(__dirname, '../public/bowedStringProcessor.js'),
    'utf8',
  );
  let RegisteredCtor: (new () => BowedWorkletInstance) | null = null;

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
    (name: string, ctor: new () => BowedWorkletInstance) => {
      if (name === 'physbox-bowed-string') RegisteredCtor = ctor;
    },
  );
  if (!RegisteredCtor) {
    throw new Error('physbox-bowed-string processor did not register');
  }
  return new (RegisteredCtor as new () => BowedWorkletInstance)();
}

function renderSamples(proc: BowedWorkletInstance, totalSamples: number): Float32Array {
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

function dftMagnitudeAt(signal: Float32Array, start: number, len: number, freqHz: number, sr: number): number {
  let re = 0;
  let im = 0;
  const w = (2 * Math.PI * freqHz) / sr;
  for (let i = 0; i < len; i++) {
    // Hann window reduces spectral leakage for accurate pitch peak checks
    const win = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (len - 1));
    const s = signal[start + i] * win;
    re += s * Math.cos(w * i);
    im -= s * Math.sin(w * i);
  }
  return Math.hypot(re, im) / len;
}

function rmsOf(signal: Float32Array, start: number, len: number): number {
  let sumSq = 0;
  for (let i = 0; i < len; i++) {
    const v = signal[start + i];
    sumSq += v * v;
  }
  return Math.sqrt(sumSq / Math.max(1, len));
}

describe('BowedStringProcessor (2x-oversampled MSW + Friedlander-Keller waveguide)', () => {
  it('self-oscillates in Helmholtz stick-slip at exact target pitches from C2 to E5 with rich harmonics', () => {
    const sr = 48000;
    const cases = [
      { label: 'C2 cello', pitchHz: 65.41, z0: 0.45, forceN: 0.85, vel: 0.30, beta: 0.12 },
      { label: 'G2 cello', pitchHz: 98.0, z0: 0.34, forceN: 0.65, vel: 0.30, beta: 0.12 },
      { label: 'D3 cello', pitchHz: 146.83, z0: 0.25, forceN: 0.52, vel: 0.30, beta: 0.12 },
      { label: 'A3 cello', pitchHz: 220.0, z0: 0.19, forceN: 0.42, vel: 0.30, beta: 0.11 },
      { label: 'E5 violin', pitchHz: 659.25, z0: 0.14, forceN: 0.35, vel: 0.28, beta: 0.11 },
    ];

    for (const c of cases) {
      const proc = instantiateBowedProcessor(sr);
      proc.port.onmessage?.({
        data: {
          type: 'UPDATE',
          pitchHz: c.pitchHz,
          bowBeta: c.beta,
          bowVelocityMps: c.vel,
          bowForceN: c.forceN,
          waveImpedanceZ0: c.z0,
          inharmonicityB: 0.00012,
          stoppedLengthFraction: 1.0,
          isFresh: true,
        },
      });

      const pcm = renderSamples(proc, Math.round(sr * 0.45));
      for (let i = 0; i < pcm.length; i++) {
        expect(Number.isFinite(pcm[i])).toBe(true);
      }

      // Steady-state segment after bow attack transient
      const winStart = Math.round(sr * 0.20);
      const winLen = Math.round(sr * 0.20);
      const steadyRms = rmsOf(pcm, winStart, winLen);
      expect(steadyRms, `${c.label} steady RMS`).toBeGreaterThan(0.015);
      expect(steadyRms, `${c.label} steady RMS bounded`).toBeLessThan(0.85);

      // Scan around target f0 (±6%) to verify Helmholtz lock accuracy within ±2.5%
      let bestF = c.pitchHz;
      let bestMag = -1;
      for (let ratio = 0.94; ratio <= 1.06; ratio += 0.004) {
        const f = c.pitchHz * ratio;
        const mag = dftMagnitudeAt(pcm, winStart, winLen, f, sr);
        if (mag > bestMag) {
          bestMag = mag;
          bestF = f;
        }
      }
      const errRatio = Math.abs(bestF - c.pitchHz) / c.pitchHz;
      expect(errRatio, `${c.label}: measured ${bestF.toFixed(2)} Hz vs target ${c.pitchHz} Hz`).toBeLessThan(0.025);

      // Verify genuine sawtooth-like upper harmonic content (2nd & 3rd harmonics present)
      const h2 = dftMagnitudeAt(pcm, winStart, winLen, c.pitchHz * 2, sr);
      const h3 = dftMagnitudeAt(pcm, winStart, winLen, c.pitchHz * 3, sr);
      expect(h2 + h3, `${c.label} upper harmonics`).toBeGreaterThan(bestMag * 0.20);
    }
  });

  it('rings down naturally on RELEASE, clears immediately on SILENCE, and stays fast in real time', () => {
    const sr = 48000;
    const proc = instantiateBowedProcessor(sr);
    proc.port.onmessage?.({
      data: {
        type: 'UPDATE',
        pitchHz: 146.83,
        bowBeta: 0.12,
        bowVelocityMps: 0.32,
        bowForceN: 0.55,
        waveImpedanceZ0: 0.25,
        inharmonicityB: 0.00015,
        isFresh: true,
      },
    });

    const t0 = performance.now();
    const bowedPcm = renderSamples(proc, Math.round(sr * 0.30));
    const bowRms = rmsOf(bowedPcm, Math.round(sr * 0.15), Math.round(sr * 0.12));
    expect(bowRms).toBeGreaterThan(0.015);

    // Release bow: free string should still ring audibly for > 150 ms while decaying cleanly
    proc.port.onmessage?.({ data: { type: 'RELEASE' } });
    const tailPcm = renderSamples(proc, Math.round(sr * 0.45));
    const earlyTailRms = rmsOf(tailPcm, Math.round(sr * 0.05), Math.round(sr * 0.08));
    const lateTailRms = rmsOf(tailPcm, Math.round(sr * 0.32), Math.round(sr * 0.10));
    expect(earlyTailRms).toBeGreaterThan(bowRms * 0.10);
    expect(lateTailRms).toBeLessThan(earlyTailRms);

    // SILENCE fades cleanly to exact zero (~8 ms de-click ramp)
    proc.port.onmessage?.({ data: { type: 'SILENCE' } });
    renderSamples(proc, 512);
    const silentPcm = renderSamples(proc, 512);
    expect(rmsOf(silentPcm, 0, silentPcm.length)).toBe(0);

    const elapsedMs = performance.now() - t0;
    // 0.75 s of 2x-oversampled audio must render far faster than real time (< 450 ms even on busy CI runners)
    expect(elapsedMs).toBeLessThan(450);
  });
});

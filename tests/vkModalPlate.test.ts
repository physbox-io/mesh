import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildVkModalPlatePayload,
  computeVkSavEnergy,
  createVkPlateSimState,
  stepVkPlateSav,
  VK_STRESS_MODES,
} from '../src/utils/acoustics/vkModalPlate';
import { estimateBodyModes, resolveTwoBodyImpact } from '../src/utils/modalAudio';
import { percussionKitPreset } from '../src/presets/percussionKit';
import type { SceneNode } from '../src/types/scene';

function makeBronzeCymbalNode(): SceneNode {
  return {
    id: 'test_crash_cymbal',
    name: 'Test B20 Crash Cymbal',
    type: 'body',
    pos: [0, 0, 0.3],
    deformMaterial: 'softMetal',
    density: 8600,
    nonlinearPlate: {
      enabled: true,
      crashSensitivity: 2.2,
      bloomDelayMs: 65,
      shimmerMix: 0.85,
      archRatio: 0.12,
    },
    geoms: [
      {
        name: 'cymbal_disk',
        type: 'cylinder',
        size: [0.175, 0.00075], // Ø350 mm, 1.5 mm thick bronze plate
        pos: [0, 0, 0],
        density: 8600,
      },
    ],
    children: [],
  };
}

describe('VK-Modal (von Kármán Airy-stress SAV) plate/cymbal solver', () => {
  it('conserves discrete SAV energy to machine precision when lossless and dissipates monotonically when damped', () => {
    const node = makeBronzeCymbalNode();
    const profile = estimateBodyModes(node);
    const built = buildVkModalPlatePayload(profile, node, 0.45, { tauC: 0.0006 });
    expect(built).not.toBeNull();

    // 1. Lossless test (zetas = 0): E^{n+1} == E^n to machine precision even at extreme nonlinear amplitude!
    const losslessPayload = {
      ...built!.payload,
      zetas: built!.payload.zetas.map(() => 0),
    };
    const stLossless = createVkPlateSimState(losslessPayload);
    const omega1 = stLossless.omega[0];
    // Strong strike into lowest modes (eta = 4.5 -> deep von Kármán nonlinear regime!)
    for (let k = 0; k < 6; k++) {
      stLossless.v[k] = 4.5 * omega1 * losslessPayload.excWeights[k];
    }
    const e0 = computeVkSavEnergy(stLossless);
    expect(e0).toBeGreaterThan(1e4);

    const dt = 1 / 96000; // 2x oversampled 48 kHz
    let maxRelDrift = 0;
    for (let step = 0; step < 1500; step++) {
      const sample = stepVkPlateSav(stLossless, dt, 1.0);
      expect(Number.isFinite(sample)).toBe(true);
      const eNow = computeVkSavEnergy(stLossless);
      const relDrift = Math.abs(eNow - e0) / e0;
      if (relDrift > maxRelDrift) maxRelDrift = relDrift;
    }
    expect(maxRelDrift).toBeLessThan(1e-10);

    // 2. Damped physical bronze test: strictly non-increasing energy E^{n+1} <= E^n
    const stDamped = createVkPlateSimState(built!.payload);
    for (let k = 0; k < stDamped.nModes; k++) {
      stDamped.v[k] = 3.0 * stDamped.omega[0] * built!.payload.excWeights[k];
    }
    const initialDampedE = computeVkSavEnergy(stDamped);
    let prevE = initialDampedE;
    for (let step = 0; step < 1000; step++) {
      const sample = stepVkPlateSav(stDamped, dt, 1.0);
      expect(Number.isFinite(sample)).toBe(true);
      const eNow = computeVkSavEnergy(stDamped);
      expect(eNow).toBeLessThanOrEqual(prevE * (1 + 1e-12));
      prevE = eNow;
    }
    expect(prevE).toBeLessThan(initialDampedE);
  });

  it('physically cascades low-mode energy upward into high Chladni shimmer modes on hard crashes vs soft taps', () => {
    const node = makeBronzeCymbalNode();
    const profile = estimateBodyModes(node);
    const built = buildVkModalPlatePayload(profile, node, 0.5, { tauC: 0.0006 });
    expect(built).not.toBeNull();

    const measureHighBandRatio = (etaScale: number): number => {
      const st = createVkPlateSimState(built!.payload);
      // Excite ONLY the lowest 4 modes (zero initial energy in modes 18..35!)
      const omega1 = st.omega[0];
      for (let k = 0; k < 4; k++) {
        st.v[k] = etaScale * omega1 * (k % 2 === 0 ? 1 : -0.8);
      }
      const initialE = computeVkSavEnergy(st) - 0.5 * st.c0;
      const dt = 1 / 96000;
      let peakHighE = 0;
      // Integrate 25 ms (2400 sub-steps at 96 kHz)
      for (let step = 0; step < 2400; step++) {
        stepVkPlateSav(st, dt, 1.0);
        if (step % 16 === 0) {
          let hiE = 0;
          for (let k = 18; k < st.nModes; k++) {
            hiE += 0.5 * (st.v[k] * st.v[k] + st.omega2[k] * st.q[k] * st.q[k]);
          }
          if (hiE > peakHighE) peakHighE = hiE;
        }
      }
      return peakHighE / Math.max(1e-9, initialE);
    };

    const softRatio = measureHighBandRatio(0.06);
    const hardRatio = measureHighBandRatio(3.2);

    // On a hard crash, cubic von Kármán coupling pumps orders of magnitude more relative
    // energy into the upper Chladni shimmer band than on a soft linear tap!
    expect(hardRatio).toBeGreaterThan(softRatio * 20);
    expect(hardRatio).toBeGreaterThan(1e-3);
  });

  it('chokes cymbal vibration rapidly when viscoelastic damping boost is applied', () => {
    const node = makeBronzeCymbalNode();
    const profile = estimateBodyModes(node);
    const built = buildVkModalPlatePayload(profile, node, 0.4);
    expect(built).not.toBeNull();

    const runWithBoost = (boost: number): number => {
      const st = createVkPlateSimState(built!.payload);
      for (let k = 0; k < st.nModes; k++) {
        st.v[k] = 2.0 * st.omega[0] * built!.payload.excWeights[k];
      }
      const dt = 1 / 96000;
      // 45 ms = 4320 sub-steps
      for (let step = 0; step < 4320; step++) {
        stepVkPlateSav(st, dt, boost);
      }
      return computeVkSavEnergy(st) - 0.5 * st.c0;
    };

    const freeE = runWithBoost(1.0);
    const chokedE = runWithBoost(90.0);
    expect(chokedE).toBeLessThan(freeE * 0.05);
  });

  it('produces a full 36-mode VK-Modal payload for the percussionKit B20 crash cymbal', () => {
    const cymbal = percussionKitPreset.nodes.find((n) => n.id === 'crash_cymbal');
    expect(cymbal).toBeDefined();

    const profile = estimateBodyModes(cymbal!, false, percussionKitPreset.nodes);
    const impact = resolveTwoBodyImpact(profile, cymbal!, {
      impulseNs: 0.9,
      sceneNodes: percussionKitPreset.nodes,
    });

    expect(impact.vkPlate).toBeDefined();
    expect(impact.vkPlate!.payload.nModes).toBe(36);
    expect(impact.vkPlate!.payload.nStress).toBe(VK_STRESS_MODES);
    expect(impact.vkPlate!.payload.freqsHz[0]).toBeGreaterThan(50);
    expect(impact.vkPlate!.payload.freqsHz[35]).toBeGreaterThan(6000);
    expect(impact.vkPlate!.etaLin).toBeGreaterThan(0.8);
    expect(impact.vkPlate!.sustainSec).toBeGreaterThan(1.5);
  });

  it('renders bright high-frequency bronze shimmer in public/vkPlateProcessor.js and chokes cleanly on DAMP', () => {
    const src = readFileSync(resolve(process.cwd(), 'public/vkPlateProcessor.js'), 'utf8');
    let ProcessorCtor: (new () => {
      port: { onmessage: ((ev: { data: unknown }) => void) | null };
      process: (inputs: unknown[], outputs: Float32Array[][]) => boolean;
    }) | null = null;

    class MockAudioWorkletProcessor {
      port: { onmessage: ((ev: { data: unknown }) => void) | null } = { onmessage: null };
    }
    const registerProcessor = (_name: string, ctor: typeof ProcessorCtor) => {
      ProcessorCtor = ctor;
    };
    const fn = new Function('AudioWorkletProcessor', 'registerProcessor', 'sampleRate', src);
    fn(MockAudioWorkletProcessor, registerProcessor, 48000);
    expect(ProcessorCtor).not.toBeNull();

    const cymbal = percussionKitPreset.nodes.find((n) => n.id === 'crash_cymbal')!;
    const profile = estimateBodyModes(cymbal, false, percussionKitPreset.nodes);
    const impact = resolveTwoBodyImpact(profile, cymbal, {
      impulseNs: 0.9,
      sceneNodes: percussionKitPreset.nodes,
    });

    const proc = new ProcessorCtor!();
    proc.port.onmessage?.({
      data: {
        type: 'STRIKE',
        ...impact.vkPlate!.payload,
        level: 0.75,
      },
    });

    // Render 0.35 s (16800 samples in 128-sample blocks)
    const nBlocks = 132;
    const pcm = new Float32Array(nBlocks * 128);
    for (let b = 0; b < nBlocks; b++) {
      const out = new Float32Array(128);
      proc.process([], [[out]]);
      pcm.set(out, b * 128);
    }

    // Measure total RMS and high-frequency energy (> ~3 kHz via first-difference energy)
    let sumSq = 0;
    let diffSq = 0;
    for (let i = 1; i < pcm.length; i++) {
      const s = pcm[i];
      expect(Number.isFinite(s)).toBe(true);
      sumSq += s * s;
      const d = s - pcm[i - 1];
      diffSq += d * d;
    }
    const rms = Math.sqrt(sumSq / pcm.length);
    const hfRatio = Math.sqrt(diffSq / Math.max(1e-12, sumSq));
    // Measure two-stage exponential contour: big initial splash (0..80 ms) dropping quickly into tail (250..350 ms)
    let earlySq = 0;
    let lateSq = 0;
    const earlyEnd = Math.floor(0.08 * 48000);
    const lateStart = Math.floor(0.25 * 48000);
    for (let i = 0; i < earlyEnd; i++) earlySq += pcm[i] * pcm[i];
    for (let i = lateStart; i < pcm.length; i++) lateSq += pcm[i] * pcm[i];
    const earlyRms = Math.sqrt(earlySq / earlyEnd);
    const lateRms = Math.sqrt(lateSq / (pcm.length - lateStart));

    expect(earlyRms).toBeGreaterThan(0.06);
    expect(lateRms).toBeLessThan(earlyRms * 0.55);
    // Rich cymbal shimmer has substantial high-frequency slope energy (hfRatio > 0.35)
    expect(hfRatio).toBeGreaterThan(0.35);

    // Choke via DAMP and verify RMS drops > 85% within 70 ms
    proc.port.onmessage?.({ data: { type: 'DAMP', strength: 0.9, holdSec: 0.2 } });
    const chokeBlocks = 30; // ~80 ms
    let tailSq = 0;
    for (let b = 0; b < chokeBlocks; b++) {
      const out = new Float32Array(128);
      proc.process([], [[out]]);
      if (b >= chokeBlocks - 6) {
        for (let i = 0; i < 128; i++) tailSq += out[i] * out[i];
      }
    }
    const chokedRms = Math.sqrt(tailSq / (6 * 128));
    expect(chokedRms).toBeLessThan(rms * 0.15);
  });
});

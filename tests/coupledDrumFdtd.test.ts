import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildCoupledDrumConfig,
  createCoupledDrumState,
  renderCoupledDrumPcm,
  stepCoupledDrumFdtd,
  triggerCoupledDrumStrike,
} from '../src/utils/acoustics/coupledDrumFdtd';
import {
  buildCoupledDrumConfig as buildCoupledDrumConfigFromMembrane,
  evaluateTensionedMembrane,
} from '../src/utils/membraneAcoustics';
import { percussionKitPreset } from '../src/presets/percussionKit';
import type { SceneNode } from '../src/types/scene';

/** Computes power spectrum magnitude at a set of DFT frequency bins (right-tapered window preserving attack). */
function dftBandPower(
  pcm: Float32Array,
  sampleRate: number,
  minHz: number,
  maxHz: number,
  stepHz: number,
): { peakHz: number; peakMag: number; centroidHz: number; totalPower: number } {
  const N = pcm.length;
  const taperStart = Math.floor(N * 0.75);
  const taperLen = Math.max(1, N - 1 - taperStart);
  let peakHz = minHz;
  let peakMag = 0;
  let weightedFreqSum = 0;
  let totalPower = 0;

  for (let f = minHz; f <= maxHz; f += stepHz) {
    const omega = (2 * Math.PI * f) / sampleRate;
    let re = 0;
    let im = 0;
    for (let n = 0; n < N; n++) {
      const win = n <= taperStart
        ? 1.0
        : 0.5 * (1 + Math.cos((Math.PI * (n - taperStart)) / taperLen));
      const x = pcm[n] * win;
      const ang = omega * n;
      re += x * Math.cos(ang);
      im -= x * Math.sin(ang);
    }
    const magSq = re * re + im * im;
    const mag = Math.sqrt(magSq);
    if (mag > peakMag) {
      peakMag = mag;
      peakHz = f;
    }
    weightedFreqSum += f * magSq;
    totalPower += magSq;
  }

  return {
    peakHz,
    peakMag,
    centroidHz: totalPower > 1e-18 ? weightedFreqSum / totalPower : 0,
    totalPower,
  };
}

function makeExtremeKevlarDrumNode(): SceneNode {
  return {
    id: 'test_kevlar_piccolo',
    name: 'Extreme High-Tension Kevlar Drum',
    type: 'body',
    pos: [0, 0, 0.2],
    deformMaterial: 'plastic',
    acousticMembrane: {
      material: 'kevlar',
      tensionNPerM: 32000,
      thicknessMm: 0.35,
      shape: 'circular',
      kettleCoupling: 1.0,
      snareBuzz: 0.75,
    },
    geoms: [
      {
        name: 'kevlar_disk',
        type: 'cylinder',
        size: [0.075, 0.001], // Small Ø150 mm head at extreme 32 kN/m tension
        density: 1440,
      },
    ],
    children: [],
  };
}

describe('Two-Way Coupled 2D Membrane + 3D Air Cavity FDTD', () => {
  const timpaniNode = percussionKitPreset.nodes.find((n) => n.id === 'timpani_head')!;
  const snareNode = percussionKitPreset.nodes.find((n) => n.id === 'snare_batter_head')!;

  it('re-exports buildCoupledDrumConfig cleanly from membraneAcoustics', () => {
    expect(buildCoupledDrumConfigFromMembrane).toBe(buildCoupledDrumConfig);
  });

  it('remains unconditionally numerically stable over 0.25 s at 48 kHz on timpani, snare, and extreme Kevlar', () => {
    const sampleRate = 48000;
    const numSamples = 12000; // 0.25 s

    const cases = [
      { name: 'timpani', node: timpaniNode, impulse: 1.2 },
      { name: 'snare', node: snareNode, impulse: 1.4 },
      { name: 'extreme_kevlar', node: makeExtremeKevlarDrumNode(), impulse: 2.0 },
    ];

    for (const c of cases) {
      const evalRes = evaluateTensionedMembrane(c.node, percussionKitPreset.nodes);
      const cfg = buildCoupledDrumConfig(c.node, evalRes?.profile, c.impulse, {
        sceneNodes: percussionKitPreset.nodes,
        sampleRate,
      });
      expect(cfg, `${c.name} config`).not.toBeNull();

      const { pcm, state } = renderCoupledDrumPcm(cfg!, numSamples);
      let maxAbs = 0;
      let sumSq = 0;
      for (let i = 0; i < numSamples; i++) {
        const s = pcm[i];
        expect(Number.isFinite(s), `${c.name} sample ${i} finite`).toBe(true);
        const a = Math.abs(s);
        if (a > maxAbs) maxAbs = a;
        sumSq += s * s;
      }
      const rms = Math.sqrt(sumSq / numSamples);
      expect(maxAbs, `${c.name} bounded`).toBeLessThanOrEqual(1.01);
      expect(rms, `${c.name} audible`).toBeGreaterThan(0.01);
      // Verify energy decays rather than growing over time
      let headSq = 0;
      let tailSq = 0;
      for (let i = 200; i < 2200; i++) headSq += pcm[i] * pcm[i];
      for (let i = numSamples - 2000; i < numSamples; i++) tailSq += pcm[i] * pcm[i];
      expect(tailSq, `${c.name} energy decays`).toBeLessThan(headSq);
      expect(Number.isFinite(state.lastBottomPressurePa)).toBe(true);
    }
  });

  it('physically shifts the fundamental pitch via two-way 3D kettle air-loading vs uncoupled membrane', () => {
    const sampleRate = 48000;
    const numSamples = 6400; // ~133 ms
    const evalRes = evaluateTensionedMembrane(timpaniNode, percussionKitPreset.nodes);

    // Center strike isolates axisymmetric (0,1) mode so kettle adiabatic stiffness shift is unmistakable
    const uncoupledCfg = buildCoupledDrumConfig(timpaniNode, evalRes?.profile, 0.85, {
      sceneNodes: percussionKitPreset.nodes,
      sampleRate,
      strikeRadiusNorm: 0.0,
      cavityCoupling: 0.0,
    })!;

    const coupledDeepCfg = buildCoupledDrumConfig(timpaniNode, evalRes?.profile, 0.85, {
      sceneNodes: percussionKitPreset.nodes,
      sampleRate,
      strikeRadiusNorm: 0.0,
      cavityCoupling: 1.0,
      cavityDepthM: 0.30,
    })!;

    const coupledShallowCfg = buildCoupledDrumConfig(timpaniNode, evalRes?.profile, 0.85, {
      sceneNodes: percussionKitPreset.nodes,
      sampleRate,
      strikeRadiusNorm: 0.0,
      cavityCoupling: 1.0,
      cavityDepthM: 0.12,
    })!;

    const uncoupled = renderCoupledDrumPcm(uncoupledCfg, numSamples);
    const coupledDeep = renderCoupledDrumPcm(coupledDeepCfg, numSamples);
    const coupledShallow = renderCoupledDrumPcm(coupledShallowCfg, numSamples);

    const specUncoupled = dftBandPower(uncoupled.membranePcm, sampleRate, 45, 360, 2);
    const specDeep = dftBandPower(coupledDeep.membranePcm, sampleRate, 45, 360, 2);
    const specShallow = dftBandPower(coupledShallow.membranePcm, sampleRate, 45, 360, 2);

    // Two-way enclosed kettle air stiffness raises (0,1) frequency above the uncoupled membrane,
    // and a smaller/shallower kettle volume stiffens the air spring even further!
    expect(specDeep.peakHz).toBeGreaterThan(specUncoupled.peakHz + 8);
    expect(specShallow.peakHz).toBeGreaterThan(specDeep.peakHz + 10);
    // Coupled kettle also generates real acoustic pressure at the kettle bottom
    expect(coupledDeep.peakBottomPressurePa).toBeGreaterThan(5.0);
    expect(uncoupled.peakBottomPressurePa).toBe(0);
  });

  it('produces measurably different spectral centroid & mode excitation for center vs off-center/rim strikes', () => {
    const sampleRate = 48000;
    const numSamples = 4800; // 100 ms
    const snareEval = evaluateTensionedMembrane(snareNode, percussionKitPreset.nodes);

    // 1. Snare batter head (snareBuzz = 0 to isolate pure membrane + rimshot mode excitation):
    //    center strike excites axisymmetric (0,1) fundamental; rim strike excites high (m,n) modes + rimshot transient!
    const centerSnareCfg = buildCoupledDrumConfig(snareNode, snareEval?.profile, 0.9, {
      sceneNodes: percussionKitPreset.nodes,
      sampleRate,
      strikeRadiusNorm: 0.0,
      strikeAngleRad: 0.0,
      snareBuzz: 0.0,
    })!;
    const rimSnareCfg = buildCoupledDrumConfig(snareNode, snareEval?.profile, 0.9, {
      sceneNodes: percussionKitPreset.nodes,
      sampleRate,
      strikeRadiusNorm: 0.84,
      strikeAngleRad: 0.35,
      snareBuzz: 0.0,
    })!;

    const centerSnare = renderCoupledDrumPcm(centerSnareCfg, numSamples);
    const rimSnare = renderCoupledDrumPcm(rimSnareCfg, numSamples);

    const centerSpec = dftBandPower(centerSnare.pcm, sampleRate, 80, 4200, 14);
    const rimSpec = dftBandPower(rimSnare.pcm, sampleRate, 80, 4200, 14);
    expect(rimSpec.centroidHz).toBeGreaterThan(centerSpec.centroidHz * 1.18);

    // Pure membrane channel on open head (cavityCoupling = 0 so (0,1) is strictly lowest mode):
    // rim strike excites higher azimuthal (1,1), (2,1), (3,1) modes -> higher membrane centroid!
    const openCenterCfg = buildCoupledDrumConfig(snareNode, snareEval?.profile, 0.9, {
      sceneNodes: percussionKitPreset.nodes,
      sampleRate,
      strikeRadiusNorm: 0.0,
      strikeAngleRad: 0.0,
      snareBuzz: 0.0,
      cavityCoupling: 0.0,
    })!;
    const openRimCfg = buildCoupledDrumConfig(snareNode, snareEval?.profile, 0.9, {
      sceneNodes: percussionKitPreset.nodes,
      sampleRate,
      strikeRadiusNorm: 0.82,
      strikeAngleRad: 0.35,
      snareBuzz: 0.0,
      cavityCoupling: 0.0,
    })!;
    const openCenter = renderCoupledDrumPcm(openCenterCfg, numSamples);
    const openRim = renderCoupledDrumPcm(openRimCfg, numSamples);
    const centerMemSpec = dftBandPower(openCenter.membranePcm, sampleRate, 80, 3200, 14);
    const rimMemSpec = dftBandPower(openRim.membranePcm, sampleRate, 80, 3200, 14);
    expect(rimMemSpec.centroidHz).toBeGreaterThan(centerMemSpec.centroidHz);
    // Azimuthal (1,1) mode (~1.59 * f_01, 330..470 Hz) is silent on center strikes and strong on rim strikes!
    const centerDipole = dftBandPower(openCenter.membranePcm, sampleRate, 330, 470, 6);
    const rimDipole = dftBandPower(openRim.membranePcm, sampleRate, 330, 470, 6);
    const centerDipoleFrac = centerDipole.totalPower / Math.max(1e-18, centerMemSpec.totalPower);
    const rimDipoleFrac = rimDipole.totalPower / Math.max(1e-18, rimMemSpec.totalPower);
    expect(rimDipoleFrac).toBeGreaterThan(centerDipoleFrac * 3.0);

    // 2. Enclosed timpani kettle: center strike excites only (0,n) axisymmetric modes,
    //    whereas off-center strike (r/R = 0.62) excites the lower azimuthal (1,1) concert-pitch dipole mode!
    const timpEval = evaluateTensionedMembrane(timpaniNode, percussionKitPreset.nodes);
    const timpCenterCfg = buildCoupledDrumConfig(timpaniNode, timpEval?.profile, 0.8, {
      sceneNodes: percussionKitPreset.nodes,
      sampleRate,
      strikeRadiusNorm: 0.0,
      strikeAngleRad: 0.0,
    })!;
    const timpOffCenterCfg = buildCoupledDrumConfig(timpaniNode, timpEval?.profile, 0.8, {
      sceneNodes: percussionKitPreset.nodes,
      sampleRate,
      strikeRadiusNorm: 0.62,
      strikeAngleRad: 0.35,
    })!;

    const timpCenter = renderCoupledDrumPcm(timpCenterCfg, numSamples);
    const timpOff = renderCoupledDrumPcm(timpOffCenterCfg, numSamples);

    // Measure low azimuthal (1,1) band (55..135 Hz) power relative to total membrane power
    const centerLow = dftBandPower(timpCenter.membranePcm, sampleRate, 55, 135, 3);
    const centerAll = dftBandPower(timpCenter.membranePcm, sampleRate, 55, 1200, 6);
    const offLow = dftBandPower(timpOff.membranePcm, sampleRate, 55, 135, 3);
    const offAll = dftBandPower(timpOff.membranePcm, sampleRate, 55, 1200, 6);

    const centerLowFrac = centerLow.totalPower / Math.max(1e-18, centerAll.totalPower);
    const offLowFrac = offLow.totalPower / Math.max(1e-18, offAll.totalPower);
    expect(offLowFrac).toBeGreaterThan(centerLowFrac * 2.0);
  });

  it('activates nonlinear high-frequency snare-wire rattle via bottom-cavity pressure when snareBuzz > 0 and stays silent when 0', () => {
    const sampleRate = 48000;
    const numSamples = 6000; // 125 ms
    const evalRes = evaluateTensionedMembrane(snareNode, percussionKitPreset.nodes);

    const snareOnCfg = buildCoupledDrumConfig(snareNode, evalRes?.profile, 1.1, {
      sceneNodes: percussionKitPreset.nodes,
      sampleRate,
      snareBuzz: 0.85,
    })!;
    const snareOffCfg = buildCoupledDrumConfig(snareNode, evalRes?.profile, 1.1, {
      sceneNodes: percussionKitPreset.nodes,
      sampleRate,
      snareBuzz: 0.0,
    })!;

    const snareOn = renderCoupledDrumPcm(snareOnCfg, numSamples);
    const snareOff = renderCoupledDrumPcm(snareOffCfg, numSamples);

    // Bottom cavity receives real acoustic pressure pulse from batter-head strike
    expect(snareOn.peakBottomPressurePa).toBeGreaterThan(10.0);

    let onSnareSq = 0;
    let offSnareSq = 0;
    for (let i = 0; i < numSamples; i++) {
      onSnareSq += snareOn.snarePcm[i] * snareOn.snarePcm[i];
      offSnareSq += snareOff.snarePcm[i] * snareOff.snarePcm[i];
    }
    const onSnareRms = Math.sqrt(onSnareSq / numSamples);
    const offSnareRms = Math.sqrt(offSnareSq / numSamples);

    // Strictly silent when snareBuzz === 0, audible crisp buzz when snareBuzz > 0
    expect(offSnareRms).toBe(0);
    expect(onSnareRms).toBeGreaterThan(0.015);

    // Snare wire energy is concentrated in the crisp high-frequency wire band (> 1.4 kHz)
    const snareSpec = dftBandPower(snareOn.snarePcm, sampleRate, 200, 7500, 40);
    expect(snareSpec.centroidHz).toBeGreaterThan(1500);
  });

  it('supports re-triggering via triggerCoupledDrumStrike and stepCoupledDrumFdtd', () => {
    const cfg = buildCoupledDrumConfig(snareNode, null, 0.7, {
      sceneNodes: percussionKitPreset.nodes,
      sampleRate: 48000,
    })!;
    const state = createCoupledDrumState(cfg);
    triggerCoupledDrumStrike(state, { strikeRadiusNorm: 0.2, impulseNs: 0.7 });
    let energy1 = 0;
    for (let i = 0; i < 600; i++) {
      const s = stepCoupledDrumFdtd(state);
      expect(Number.isFinite(s)).toBe(true);
      energy1 += s * s;
    }
    expect(energy1).toBeGreaterThan(0.01);

    // Re-strike off-center on the live vibrating drumhead
    triggerCoupledDrumStrike(state, { strikeRadiusNorm: 0.8, impulseNs: 0.9 });
    let energy2 = 0;
    for (let i = 0; i < 600; i++) {
      const s = stepCoupledDrumFdtd(state);
      expect(Number.isFinite(s)).toBe(true);
      energy2 += s * s;
    }
    expect(energy2).toBeGreaterThan(0.01);
  });

  it('loads public/coupledDrumProcessor.js, renders finite PCM audio, damps cleanly, and silences immediately', () => {
    const src = readFileSync(resolve(process.cwd(), 'public/coupledDrumProcessor.js'), 'utf8');
    let registeredName = '';
    let ProcessorCtor: (new () => {
      port: { onmessage: ((ev: { data: unknown }) => void) | null };
      process: (inputs: unknown[], outputs: Float32Array[][]) => boolean;
    }) | null = null;

    class MockAudioWorkletProcessor {
      port: { onmessage: ((ev: { data: unknown }) => void) | null } = { onmessage: null };
    }
    const registerProcessor = (name: string, ctor: typeof ProcessorCtor) => {
      registeredName = name;
      ProcessorCtor = ctor;
    };

    const fn = new Function('AudioWorkletProcessor', 'registerProcessor', 'sampleRate', src);
    fn(MockAudioWorkletProcessor, registerProcessor, 48000);

    expect(registeredName).toBe('physbox-coupled-drum');
    expect(ProcessorCtor).not.toBeNull();

    const evalRes = evaluateTensionedMembrane(snareNode, percussionKitPreset.nodes);
    const cfg = buildCoupledDrumConfig(snareNode, evalRes?.profile, 1.0, {
      sceneNodes: percussionKitPreset.nodes,
      sampleRate: 48000,
    })!;

    const proc = new ProcessorCtor!();
    proc.port.onmessage?.({
      data: {
        type: 'STRIKE',
        config: cfg,
        level: 0.85,
      },
    });

    // Render 0.15 s (7200 samples in 128-sample AudioWorklet blocks)
    const nBlocks = 56;
    const pcm = new Float32Array(nBlocks * 128);
    let sumSq = 0;
    for (let b = 0; b < nBlocks; b++) {
      const out = new Float32Array(128);
      const keepAlive = proc.process([], [[out]]);
      expect(keepAlive).toBe(true);
      pcm.set(out, b * 128);
      for (let i = 0; i < 128; i++) {
        expect(Number.isFinite(out[i])).toBe(true);
        sumSq += out[i] * out[i];
      }
    }
    const rms = Math.sqrt(sumSq / pcm.length);
    expect(rms).toBeGreaterThan(0.02);

    // Apply hand/felt muting via DAMP and verify RMS drops sharply within 70 ms
    proc.port.onmessage?.({ data: { type: 'DAMP', strength: 0.95, holdSec: 0.2 } });
    const dampBlocks = 28; // ~75 ms
    let tailSq = 0;
    for (let b = 0; b < dampBlocks; b++) {
      const out = new Float32Array(128);
      proc.process([], [[out]]);
      if (b >= dampBlocks - 6) {
        for (let i = 0; i < 128; i++) tailSq += out[i] * out[i];
      }
    }
    const dampedRms = Math.sqrt(tailSq / (6 * 128));
    expect(dampedRms).toBeLessThan(rms * 0.2);

    // SILENCE immediately zeroes output on the very next render quantum
    proc.port.onmessage?.({ data: { type: 'STRIKE', config: cfg, level: 0.85 } });
    const preOut = new Float32Array(128);
    proc.process([], [[preOut]]);
    proc.port.onmessage?.({ data: { type: 'SILENCE' } });
    const postOut = new Float32Array(128);
    proc.process([], [[postOut]]);
    let postPeak = 0;
    for (let i = 0; i < 128; i++) {
      postPeak = Math.max(postPeak, Math.abs(postOut[i]));
    }
    expect(postPeak).toBe(0);
  });
});

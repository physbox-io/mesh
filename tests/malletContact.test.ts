import { describe, expect, it } from 'vitest';
import {
  computeNonlinearContactPatchRadius,
  inferMalletMaterialClass,
  precomputeMalletContactTable,
  solveMalletContact,
  type MalletMaterialClass,
} from '../src/utils/acoustics/malletContact';
import {
  estimateBodyModes,
  resolveTwoBodyImpact,
} from '../src/utils/modalAudio';
import { solveContactFrictionVoice } from '../src/utils/contactFrictionAcoustics';
import { marimbaCascadePreset } from '../src/presets/marimbaCascade';
import { tuningForkC4Preset } from '../src/presets/tuningForkC4';
import type { SceneNode } from '../src/types/scene';

const RIGID_TARGET = {
  modulusPa: 200e9,
  poisson: 0.30,
  radiusM: 0.05,
  massKg: 0.40,
  materialClass: 'steel' as MalletMaterialClass,
};

function makeMalletInput(
  materialClass: MalletMaterialClass,
  modulusPa: number,
  radiusM = 0.012,
  massKg = 0.028,
) {
  return {
    modulusPa,
    poisson: 0.30,
    radiusM,
    massKg,
    materialClass,
  };
}

describe('Nonlinear Mallet/Hammer Contact (Hunt–Crossley + Stulov)', () => {
  it('shortens contact duration and shifts spectrum brighter with higher strike velocity', () => {
    const feltHammer = makeMalletInput('felt_yarn', 0.09e9);
    const soft = solveMalletContact({
      bodyA: RIGID_TARGET,
      bodyB: feltHammer,
      impactVelocityMps: 0.25,
    });
    const medium = solveMalletContact({
      bodyA: RIGID_TARGET,
      bodyB: feltHammer,
      impactVelocityMps: 1.2,
    });
    const hard = solveMalletContact({
      bodyA: RIGID_TARGET,
      bodyB: feltHammer,
      impactVelocityMps: 4.5,
    });

    // Strict monotonic decrease in contact duration with velocity
    expect(hard.tauC).toBeLessThan(medium.tauC);
    expect(medium.tauC).toBeLessThan(soft.tauC);
    // Felt/yarn (p ~ 2.85) has strong dynamic contrast (> 2x shorter tauC from pp to ff)
    expect(soft.tauC / hard.tauC).toBeGreaterThan(2.0);

    // Brightness shift: higher -6 dB cutoff & higher HF/LF spectral ratio at high velocity
    expect(hard.spectralCutoffHz).toBeGreaterThan(medium.spectralCutoffHz);
    expect(medium.spectralCutoffHz).toBeGreaterThan(soft.spectralCutoffHz);

    const hfLfSoft = soft.evaluateSpectralWeight(1600) / Math.max(1e-6, soft.evaluateSpectralWeight(150));
    const hfLfHard = hard.evaluateSpectralWeight(1600) / Math.max(1e-6, hard.evaluateSpectralWeight(150));
    expect(hfLfHard).toBeGreaterThan(hfLfSoft * 1.5);

    // Peak force grows strongly with velocity
    expect(hard.peakForceN).toBeGreaterThan(medium.peakForceN * 3.0);
    expect(medium.peakForceN).toBeGreaterThan(soft.peakForceN * 3.0);

    // Felt (p ~ 2.85) shows a steeper relative velocity-duration compression than Hertzian steel (p = 1.5)
    const steelMallet = makeMalletInput('steel', 200e9);
    const steelSoft = solveMalletContact({ bodyA: RIGID_TARGET, bodyB: steelMallet, impactVelocityMps: 0.25 });
    const steelHard = solveMalletContact({ bodyA: RIGID_TARGET, bodyB: steelMallet, impactVelocityMps: 4.5 });
    expect(soft.tauC / hard.tauC).toBeGreaterThan(steelSoft.tauC / steelHard.tauC);
  });

  it('orders high-frequency spectral bandwidth monotonically: steel > wood > plastic > rubber > felt/yarn', () => {
    const v0 = 1.5;
    const steel = solveMalletContact({ bodyA: RIGID_TARGET, bodyB: makeMalletInput('steel', 200e9), impactVelocityMps: v0 });
    const wood = solveMalletContact({ bodyA: RIGID_TARGET, bodyB: makeMalletInput('hardwood', 12.5e9), impactVelocityMps: v0 });
    const plastic = solveMalletContact({ bodyA: RIGID_TARGET, bodyB: makeMalletInput('plastic', 2.6e9), impactVelocityMps: v0 });
    const rubber = solveMalletContact({ bodyA: RIGID_TARGET, bodyB: makeMalletInput('rubber', 0.14e9), impactVelocityMps: v0 });
    const felt = solveMalletContact({ bodyA: RIGID_TARGET, bodyB: makeMalletInput('felt_yarn', 0.08e9), impactVelocityMps: v0 });

    // Contact duration increases from hardest to softest
    expect(steel.tauC).toBeLessThan(wood.tauC);
    expect(wood.tauC).toBeLessThan(plastic.tauC);
    expect(plastic.tauC).toBeLessThan(rubber.tauC);
    expect(rubber.tauC).toBeLessThan(felt.tauC);

    // Spectral bandwidth (-6 dB cutoff) decreases from steel -> wood -> plastic -> rubber -> felt
    expect(steel.spectralCutoffHz).toBeGreaterThan(wood.spectralCutoffHz);
    expect(wood.spectralCutoffHz).toBeGreaterThan(plastic.spectralCutoffHz);
    expect(plastic.spectralCutoffHz).toBeGreaterThan(rubber.spectralCutoffHz);
    expect(rubber.spectralCutoffHz).toBeGreaterThan(felt.spectralCutoffHz);
  });

  it('models hysteretic energy dissipation and asymmetric unloading for felt/rubber vs elastic steel', () => {
    const v0 = 1.8;
    const steel = solveMalletContact({ bodyA: RIGID_TARGET, bodyB: makeMalletInput('steel', 200e9), impactVelocityMps: v0 });
    const rubber = solveMalletContact({ bodyA: RIGID_TARGET, bodyB: makeMalletInput('rubber', 0.14e9), impactVelocityMps: v0 });
    const felt = solveMalletContact({ bodyA: RIGID_TARGET, bodyB: makeMalletInput('felt_yarn', 0.08e9), impactVelocityMps: v0 });

    // Steel is nearly elastic and symmetric
    expect(steel.restitution).toBeGreaterThan(0.92);
    expect(steel.energyLossRatio).toBeLessThan(0.15);
    expect(steel.peakTimeRatio).toBeGreaterThan(0.46);
    expect(steel.peakTimeRatio).toBeLessThan(0.54);

    // Felt/yarn and rubber exhibit strong hysteretic energy loss and faster rise than unloading
    expect(rubber.restitution).toBeLessThan(0.80);
    expect(rubber.energyLossRatio).toBeGreaterThan(0.35);
    expect(rubber.peakTimeRatio).toBeLessThan(0.47);

    expect(felt.restitution).toBeLessThan(0.75);
    expect(felt.energyLossRatio).toBeGreaterThan(0.40);
    expect(felt.peakTimeRatio).toBeLessThan(0.46);
    expect(felt.stulovEpsilon).toBeGreaterThan(0.18);
  });

  it('produces exact normalized spectral weights W(0)=1 matching the pulse DFT without NaN/Infinity', () => {
    const felt = solveMalletContact({
      bodyA: RIGID_TARGET,
      bodyB: makeMalletInput('felt_yarn', 0.08e9),
      impactVelocityMps: 1.4,
    });

    expect(felt.evaluateSpectralWeight(0)).toBeCloseTo(1.0, 5);
    expect(felt.normalizedPulse.length).toBe(64);

    // Cross-check interpolated spectral table against direct DFT at f = 0.6 / tauC
    const testFreq = 0.6 / felt.tauC;
    const wInterp = felt.evaluateSpectralWeight(testFreq);
    let area = 0;
    let re = 0;
    let im = 0;
    const n = felt.normalizedPulse.length;
    for (let i = 0; i < n; i++) {
      const val = felt.normalizedPulse[i];
      area += val;
      const phi = 2 * Math.PI * (testFreq * felt.tauC) * ((i + 0.5) / n);
      re += val * Math.cos(phi);
      im -= val * Math.sin(phi);
    }
    const wExact = Math.hypot(re, im) / area;
    expect(Math.abs(wInterp - wExact)).toBeLessThan(0.015);

    for (const f of [20, 100, 440, 1200, 4000, 12000, 18000]) {
      const w = felt.evaluateSpectralWeight(f);
      expect(Number.isFinite(w)).toBe(true);
      expect(w).toBeGreaterThanOrEqual(0);
      expect(w).toBeLessThanOrEqual(1);
    }
  });

  it('precomputes cache tables cleanly and executes cached impacts in < 0.1 ms per strike', () => {
    const cachedCount = precomputeMalletContactTable();
    expect(cachedCount).toBeGreaterThanOrEqual(20);

    const feltHammer = makeMalletInput('felt_yarn', 0.08e9);
    // Warm up specific key
    solveMalletContact({ bodyA: RIGID_TARGET, bodyB: feltHammer, impactVelocityMps: 1.5 });

    const iters = 500;
    const t0 = performance.now();
    let acc = 0;
    for (let i = 0; i < iters; i++) {
      const res = solveMalletContact({
        bodyA: RIGID_TARGET,
        bodyB: feltHammer,
        impactVelocityMps: 1.5,
      });
      acc += res.evaluateModalExcitation(440) + res.evaluateModalExcitation(1760);
    }
    const elapsedPerImpactMs = (performance.now() - t0) / iters;
    expect(acc).toBeGreaterThan(0);
    expect(elapsedPerImpactMs).toBeLessThan(0.1);
  });

  it('integrates cleanly through resolveTwoBodyImpact on marimba, tuning fork, and edge-case inputs', () => {
    const c4Bar = marimbaCascadePreset.nodes.find((n) => n.id === 'marimba_bar_c4')!;
    const softMallet = marimbaCascadePreset.nodes.find((n) => n.id === 'mallet_1')!;
    const steelMallet = marimbaCascadePreset.nodes.find((n) => n.id === 'mallet_6')!;
    const barProfile = estimateBodyModes(c4Bar, false, marimbaCascadePreset.nodes);

    const softTap = resolveTwoBodyImpact(barProfile, c4Bar, {
      impulseNs: 0.03,
      strikerNode: softMallet,
      strikerGeomName: 'mallet_head_0',
      localPoint: [0, 0, 0.008],
    });
    const hardStrike = resolveTwoBodyImpact(barProfile, c4Bar, {
      impulseNs: 0.25,
      strikerNode: softMallet,
      strikerGeomName: 'mallet_head_0',
      localPoint: [0, 0, 0.008],
    });
    const steelStrike = resolveTwoBodyImpact(barProfile, c4Bar, {
      impulseNs: 0.08,
      strikerNode: steelMallet,
      strikerGeomName: 'mallet_head_5',
      localPoint: [0, 0, 0.008],
    });

    expect(softTap.malletContact).toBeDefined();
    expect(hardStrike.malletContact).toBeDefined();
    expect(hardStrike.tauC).toBeLessThan(softTap.tauC);
    expect(hardStrike.effectiveBrightness).toBeGreaterThan(softTap.effectiveBrightness);
    expect(steelStrike.tauC).toBeLessThan(softTap.tauC * 0.45);
    expect(softTap.voices[0].gain).toBeGreaterThan(0.2);

    for (const impact of [softTap, hardStrike, steelStrike]) {
      expect(Number.isFinite(impact.tauC)).toBe(true);
      expect(Number.isFinite(impact.effectiveBrightness)).toBe(true);
      for (const v of impact.voices) {
        expect(Number.isFinite(v.freqHz)).toBe(true);
        expect(Number.isFinite(v.gain)).toBe(true);
        expect(Number.isFinite(v.decaySec)).toBe(true);
      }
    }

    // Tuning fork struck by rosewood mallet keeps strong audible fundamental
    const fork = tuningForkC4Preset.nodes.find((n) => n.id === 'steel_tuning_fork')!;
    const mallet = tuningForkC4Preset.nodes.find((n) => n.id === 'fork_mallet_stand')!.children![0];
    const forkProfile = estimateBodyModes(fork, false, tuningForkC4Preset.nodes);
    const forkHit = resolveTwoBodyImpact(forkProfile, fork, {
      impulseNs: 0.05,
      strikerNode: mallet,
      localPoint: [0.0156, 0, 0.21],
    });
    expect(forkHit.voices.length).toBeGreaterThanOrEqual(2);
    expect(forkHit.voices[0].gain).toBeGreaterThan(0.15);

    // Sanitization against NaN / 0 impulse
    const safeNan = resolveTwoBodyImpact(barProfile, c4Bar, {
      impulseNs: Number.NaN,
      strikerNode: softMallet,
    });
    expect(Number.isFinite(safeNan.tauC)).toBe(true);
    expect(safeNan.voices.every((v) => Number.isFinite(v.gain) && Number.isFinite(v.freqHz))).toBe(true);
  });

  it('wires nonlinear contact-patch compliance into continuous friction brush/felt sweeps', () => {
    const aHertz = computeNonlinearContactPatchRadius(2.0, 0.015, 1e9, 1.5);
    const aFelt = computeNonlinearContactPatchRadius(2.0, 0.015, 1e9, 2.85);
    expect(aFelt).toBeGreaterThan(aHertz * 1.3);

    const brushNode: SceneNode = {
      id: 'felt_brush',
      name: 'Felt Brush Sweep',
      type: 'body',
      pos: [0, 0, 0],
      deformMaterial: 'rubber',
      geoms: [{ name: 'felt_pad', type: 'sphere', size: [0.015] }],
      children: [],
    };
    const steelNode: SceneNode = {
      id: 'steel_rod',
      name: 'Steel Rod',
      type: 'body',
      pos: [0, 0, 0],
      deformMaterial: 'steel',
      geoms: [{ name: 'rod', type: 'sphere', size: [0.015] }],
      children: [],
    };
    expect(inferMalletMaterialClass(brushNode, 'felt_pad', 0.1e9)).toBe('felt_yarn');

    const baseEv = {
      pairId: 'test:brush',
      nodeId: 'test',
      otherNodeId: 'world',
      normalForce: 1.5,
      tangentSpeed: 0.35,
      rollingRatio: 0.05,
      muFriction: 0.45,
      contactDurationSec: 0.15,
    };
    const brushVoice = solveContactFrictionVoice(baseEv, { primaryNode: brushNode });
    const steelVoice = solveContactFrictionVoice(baseEv, { primaryNode: steelNode });
    expect(brushVoice.active).toBe(true);
    expect(steelVoice.active).toBe(true);
    expect(brushVoice.patchLowpassHz).toBeLessThan(steelVoice.patchLowpassHz);
  });
});

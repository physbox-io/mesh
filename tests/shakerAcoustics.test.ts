import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import type { AcousticShakerKind, SceneNode } from '../src/types/scene';
import type { ShakerVoiceTelemetry } from '../src/workers/physicsWorkerProtocol';
import {
  deriveShakerGeometry,
  solveShakerAcousticVoice,
} from '../src/utils/shakerAcoustics';
import { normalizeAcousticFields } from '../src/utils/incomingBodyCheck';
import { sceneHasInstruments } from '../src/utils/sceneSound';
import { PRESETS } from '../src/presets/presetScenes';
import { shakerPercussionPreset } from '../src/presets/shakerPercussion';

function makeTelemetry(overrides: Partial<ShakerVoiceTelemetry> = {}): ShakerVoiceTelemetry {
  return {
    nodeId: 'test_shaker',
    linearSpeedMps: 0,
    linearAccelMps2: 0,
    peakAccelMps2: 0,
    jerkMps3: 0,
    peakJerkMps3: 0,
    angularSpeedRadPerSec: 0,
    gravityAxisProj: 0,
    signedGravityProj: 0,
    worldPos: [0, 0, 0.25],
    ...overrides,
  };
}

function makeHollowNode(id: string, outerSize: number[], type: 'ellipsoid' | 'cylinder' = 'ellipsoid'): SceneNode {
  return {
    id,
    name: id,
    pos: [0, 0, 0.2],
    csgEnabled: true,
    geoms: [
      { name: `${id}_outer`, type, size: outerSize, pos: [0, 0, 0] },
      { name: `${id}_inner`, type, size: outerSize.map((v) => v * 0.82), pos: [0, 0, 0], csg: 'difference' },
    ],
  };
}

function loadShakerDspCore() {
  const workletPath = resolve(process.cwd(), 'public/shakerAudioProcessor.js');
  const code = readFileSync(workletPath, 'utf8');
  const sandbox: Record<string, unknown> = {
    Math,
    Float32Array,
    Float64Array,
    Array,
    Number,
    Object,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(code, sandbox);
  return sandbox.__PhysBoxShakerDspCore as new (sr: number) => {
    applyUpdate(msg: unknown): void;
    silenceNow(): void;
    processBlock(out: Float32Array): void;
  };
}

describe('shakerAcoustics solver & PhISEM AudioWorklet', () => {
  it('produces zero excitation when stationary for every shaker kind', () => {
    const kinds: AcousticShakerKind[] = [
      'maraca',
      'rainstick',
      'tambourine',
      'cabasa',
      'guiro',
      'sleigh_bells',
    ];
    const quiet = makeTelemetry();
    for (const kind of kinds) {
      const voice = solveShakerAcousticVoice(quiet, { kind });
      expect(voice.active).toBe(false);
      expect(voice.gain).toBe(0);
      expect(voice.eventRateHz).toBe(0);
      expect(voice.burstEnergy).toBe(0);
    }
  });

  it('derives maraca shell resonance from 3D cavity dimensions and drives bursts from acceleration', () => {
    const smallGourd = makeHollowNode('small_maraca', [0.032, 0.032, 0.042], 'ellipsoid');
    const largeGourd = makeHollowNode('large_maraca', [0.068, 0.068, 0.088], 'ellipsoid');

    const smallGeom = deriveShakerGeometry({ kind: 'maraca', shellMaterial: 'gourd' }, smallGourd);
    const largeGeom = deriveShakerGeometry({ kind: 'maraca', shellMaterial: 'gourd' }, largeGourd);
    expect(smallGeom.shellResonanceHz).toBeGreaterThan(largeGeom.shellResonanceHz * 1.4);

    const gentleShake = solveShakerAcousticVoice(
      makeTelemetry({ linearAccelMps2: 2.5, peakAccelMps2: 3.0, jerkMps3: 40 }),
      { kind: 'maraca', grainCount: 95, grainMaterial: 'seed', shellMaterial: 'gourd', fillFraction: 0.28 },
      smallGourd,
    );
    const hardShake = solveShakerAcousticVoice(
      makeTelemetry({ linearAccelMps2: 14.0, peakAccelMps2: 18.0, jerkMps3: 320 }),
      { kind: 'maraca', grainCount: 95, grainMaterial: 'seed', shellMaterial: 'gourd', fillFraction: 0.28 },
      smallGourd,
    );

    expect(gentleShake.active).toBe(true);
    expect(hardShake.active).toBe(true);
    expect(hardShake.eventRateHz).toBeGreaterThan(gentleShake.eventRateHz);
    expect(hardShake.gain).toBeGreaterThan(gentleShake.gain);
    expect(hardShake.reboundDelayMs).toBeGreaterThanOrEqual(12);
    expect(hardShake.shellBands).toHaveLength(3);
  });

  it('drives rainstick trickle rate proportionally to |sin(tilt)| even at zero linear acceleration', () => {
    const tube = makeHollowNode('rainstick', [0.028, 0.24], 'cylinder');
    const spec = { kind: 'rainstick' as const, grainCount: 220, grainMaterial: 'seed' as const, shellMaterial: 'bamboo' as const };

    const flat = solveShakerAcousticVoice(makeTelemetry({ gravityAxisProj: 0 }), spec, tube);
    expect(flat.active).toBe(false);
    expect(flat.eventRateHz).toBe(0);

    const tilt20 = solveShakerAcousticVoice(
      makeTelemetry({ gravityAxisProj: Math.sin((20 * Math.PI) / 180) }),
      spec,
      tube,
    );
    const tilt60 = solveShakerAcousticVoice(
      makeTelemetry({ gravityAxisProj: Math.sin((60 * Math.PI) / 180) }),
      spec,
      tube,
    );

    expect(tilt20.active).toBe(true);
    expect(tilt60.active).toBe(true);
    expect(tilt60.eventRateHz).toBeGreaterThan(tilt20.eventRateHz * 2.0);
    expect(tilt60.gain).toBeGreaterThan(tilt20.gain);
  });

  it('produces high-Q metallic jingle partials for tambourine and sleigh bells', () => {
    const shake = makeTelemetry({ linearAccelMps2: 9.5, peakAccelMps2: 12.0, jerkMps3: 180, angularSpeedRadPerSec: 3.5 });

    const tamb = solveShakerAcousticVoice(shake, { kind: 'tambourine', grainMaterial: 'brass', grainCount: 16 });
    expect(tamb.active).toBe(true);
    expect(tamb.jingleMix).toBeGreaterThan(0.6);
    expect(tamb.jinglePartials.length).toBe(12);
    for (const p of tamb.jinglePartials) {
      expect(p.freqHz).toBeGreaterThanOrEqual(4800);
      expect(p.freqHz).toBeLessThanOrEqual(17500);
      expect(p.q).toBeGreaterThanOrEqual(25);
    }

    const bells = solveShakerAcousticVoice(shake, { kind: 'sleigh_bells', grainMaterial: 'brass', grainCount: 24 });
    expect(bells.active).toBe(true);
    expect(bells.jingleMix).toBeGreaterThan(0.7);
    expect(bells.jinglePartials.length).toBe(6);
    for (const p of bells.jinglePartials) {
      expect(p.q).toBeGreaterThanOrEqual(55);
    }
  });

  it('produces periodic guiro ratchet clicks proportional to speed and rotational cabasa grain density', () => {
    const guiroNode = makeHollowNode('guiro', [0.045, 0.14], 'cylinder');
    const slowGuiro = solveShakerAcousticVoice(
      makeTelemetry({ linearSpeedMps: 0.25 }),
      { kind: 'guiro', grainCount: 36 },
      guiroNode,
    );
    const fastGuiro = solveShakerAcousticVoice(
      makeTelemetry({ linearSpeedMps: 0.75 }),
      { kind: 'guiro', grainCount: 36 },
      guiroNode,
    );
    expect(slowGuiro.active).toBe(true);
    expect(fastGuiro.active).toBe(true);
    expect(fastGuiro.periodicRateHz).toBeGreaterThan(slowGuiro.periodicRateHz * 2.5);

    const slowCabasa = solveShakerAcousticVoice(
      makeTelemetry({ angularSpeedRadPerSec: 1.5 }),
      { kind: 'cabasa', grainCount: 160, grainMaterial: 'steel' },
    );
    const fastCabasa = solveShakerAcousticVoice(
      makeTelemetry({ angularSpeedRadPerSec: 6.0 }),
      { kind: 'cabasa', grainCount: 160, grainMaterial: 'steel' },
    );
    expect(slowCabasa.active).toBe(true);
    expect(fastCabasa.eventRateHz).toBeGreaterThan(slowCabasa.eventRateHz * 1.5);
  });

  it('normalizes and validates acousticShaker in incomingBodyCheck', () => {
    const validNode = normalizeAcousticFields({
      id: 'm1',
      name: 'Maraca',
      pos: [0, 0, 0.2],
      geoms: [{ name: 'g', type: 'sphere', size: [0.04], pos: [0, 0, 0] }],
      acousticShaker: {
        kind: 'maraca',
        grainCount: 999, // clamped to 400
        fillFraction: 0.99, // clamped to 0.85
        shakerBrightness: 1.5, // clamped to 1
      },
    });
    expect(validNode.acousticShaker?.grainCount).toBe(400);
    expect(validNode.acousticShaker?.fillFraction).toBe(0.85);
    expect(validNode.acousticShaker?.shakerBrightness).toBe(1);

    expect(() =>
      normalizeAcousticFields({
        id: 'bad',
        name: 'Bad',
        pos: [0, 0, 0.2],
        geoms: [],
        acousticShaker: { kind: 'cowbell' as AcousticShakerKind },
      }),
    ).toThrow(/acousticShaker\.kind/);
  });

  it('AudioWorklet DSP produces bounded non-zero PCM when driven and silences cleanly when stopped', () => {
    const ShakerDspCore = loadShakerDspCore();
    const cases: Array<{ name: string; payload: ReturnType<typeof solveShakerAcousticVoice> }> = [
      {
        name: 'maraca',
        payload: solveShakerAcousticVoice(
          makeTelemetry({ linearAccelMps2: 12, peakAccelMps2: 15, jerkMps3: 240 }),
          { kind: 'maraca', grainCount: 110, grainMaterial: 'seed', shellMaterial: 'gourd' },
        ),
      },
      {
        name: 'rainstick',
        payload: solveShakerAcousticVoice(
          makeTelemetry({ gravityAxisProj: 0.78 }),
          { kind: 'rainstick', grainCount: 220, grainMaterial: 'seed', shellMaterial: 'bamboo' },
        ),
      },
      {
        name: 'tambourine',
        payload: solveShakerAcousticVoice(
          makeTelemetry({ linearAccelMps2: 10, peakAccelMps2: 14, jerkMps3: 200 }),
          { kind: 'tambourine', grainCount: 16, grainMaterial: 'brass', shellMaterial: 'wood' },
        ),
      },
      {
        name: 'guiro',
        payload: solveShakerAcousticVoice(
          makeTelemetry({ linearSpeedMps: 0.65 }),
          { kind: 'guiro', grainCount: 36, grainMaterial: 'wood', shellMaterial: 'gourd' },
        ),
      },
    ];

    for (const tc of cases) {
      const dsp = new ShakerDspCore(48000);
      dsp.applyUpdate(tc.payload);

      let peak = 0;
      let sumSq = 0;
      const block = new Float32Array(128);
      for (let b = 0; b < 40; b++) {
        dsp.processBlock(block);
        for (let i = 0; i < block.length; i++) {
          const s = block[i];
          expect(Number.isFinite(s)).toBe(true);
          expect(Math.abs(s)).toBeLessThanOrEqual(1.0);
          if (Math.abs(s) > peak) peak = Math.abs(s);
          sumSq += s * s;
        }
      }
      const rms = Math.sqrt(sumSq / (40 * 128));
      expect(peak, `${tc.name} peak should be audible`).toBeGreaterThan(0.02);
      expect(rms, `${tc.name} rms should be audible`).toBeGreaterThan(0.002);

      // Stop naturally and verify decay toward silence
      dsp.applyUpdate({ ...tc.payload, active: false, gain: 0, eventRateHz: 0, burstEnergy: 0, periodicRateHz: 0 });
      for (let b = 0; b < 180; b++) {
        dsp.processBlock(block);
      }
      let tailPeak = 0;
      for (let i = 0; i < block.length; i++) {
        if (Math.abs(block[i]) > tailPeak) tailPeak = Math.abs(block[i]);
      }
      expect(tailPeak, `${tc.name} should decay cleanly`).toBeLessThan(peak * 0.08);

      // Synchronous instant silence check
      dsp.silenceNow();
      dsp.processBlock(block);
      let afterSilencePeak = 0;
      for (let i = 0; i < block.length; i++) {
        if (Math.abs(block[i]) > afterSilencePeak) afterSilencePeak = Math.abs(block[i]);
      }
      expect(afterSilencePeak).toBe(0);
    }
  });

  it('registers shaker_percussion preset with real hollow CSG geometry and instruments recognition', () => {
    expect(PRESETS.shaker_percussion).toBeDefined();
    expect(PRESETS.shaker_percussion.sound).toBe(true);
    expect(sceneHasInstruments(shakerPercussionPreset.nodes)).toBe(true);

    const allNodes: SceneNode[] = [];
    const walk = (nodes: SceneNode[]) => {
      for (const n of nodes) {
        allNodes.push(n);
        if (n.children) walk(n.children);
      }
    };
    walk(shakerPercussionPreset.nodes);

    const maraca = allNodes.find((n) => n.id === 'maraca_shaker');
    const rainstick = allNodes.find((n) => n.id === 'bamboo_rainstick');
    const tambourine = allNodes.find((n) => n.id === 'concert_tambourine');

    expect(maraca?.csgEnabled).toBe(true);
    expect(maraca?.acousticShaker?.kind).toBe('maraca');
    expect(maraca?.geoms.some((g) => g.csg === 'difference')).toBe(true);

    expect(rainstick?.csgEnabled).toBe(true);
    expect(rainstick?.acousticShaker?.kind).toBe('rainstick');
    expect(rainstick?.geoms.some((g) => g.csg === 'difference')).toBe(true);

    expect(tambourine?.csgEnabled).toBe(true);
    expect(tambourine?.acousticShaker?.kind).toBe('tambourine');
    expect(tambourine?.geoms.some((g) => g.csg === 'difference')).toBe(true);
    expect(tambourine?.geoms.filter((g) => g.name.startsWith('jingle_pair_')).length).toBe(16);
  });
});

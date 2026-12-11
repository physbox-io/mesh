import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import type { SceneGeom, SceneNode } from '../src/types/scene';
import { crystalBowlsPreset } from '../src/presets/crystalBowls';
import { PRESETS } from '../src/presets/presetScenes';
import { PRESET_SHELF } from '../src/utils/sceneCatalog';
import { PRESET_NOTE_CARDS } from '../src/utils/noteCards';
import { solveContactFrictionVoice } from '../src/utils/contactFrictionAcoustics';
import { checkMeshInertia } from '../src/utils/meshInertiaCheck';
import { analyzeMesh, weldByPosition } from '../src/utils/meshIntegrity';
import { estimateBodyModes, resolveTwoBodyImpact } from '../src/utils/modalAudio';
import { meshIntegrity } from '../src/utils/sceneSummary';
import { simulate } from './helpers/simulate';

function collectAllMeshGeoms(nodes: SceneNode[], out: { node: SceneNode; geom: SceneGeom }[] = []) {
  for (const node of nodes) {
    for (const geom of node.geoms ?? []) {
      if (geom.type === 'mesh') out.push({ node, geom });
    }
    if (node.children?.length) collectAllMeshGeoms(node.children, out);
  }
  return out;
}

describe('Crystal Singing Bowls Preset (crystal_bowls)', () => {
  it('registers crystal_bowls on shelf "Instruments" with sound enabled and a note card', () => {
    expect(PRESETS.crystal_bowls).toBeDefined();
    expect(PRESETS.crystal_bowls.sound).toBe(true);
    expect(PRESET_SHELF.crystal_bowls).toBe('Instruments');
    expect(PRESET_NOTE_CARDS.crystal_bowls).toBeTruthy();
  });

  it('builds watertight, consistently outward-wound 2-manifold meshes for all 3 quartz bowls, O-rings, and maple plinths', () => {
    const allMeshes = collectAllMeshGeoms(crystalBowlsPreset.nodes);
    // 3 bowls + 3 plinths + 3 silicone O-rings = 9 closed 2-manifold meshes
    expect(allMeshes.length).toBe(9);

    for (const { geom } of allMeshes) {
      expect(geom.vertices?.length).toBeGreaterThan(9);
      expect(geom.renderVertices?.length).toBe(geom.vertices!.length);
      expect(geom.faces?.length).toBeGreaterThan(12);

      const weldedZ = weldByPosition(geom.renderVertices!, geom.faces!);
      const mZ = analyzeMesh(weldedZ.positions, weldedZ.faces)!;
      expect(mZ, `${geom.name} Z-up analyzeMesh`).not.toBeNull();
      expect(mZ.closed, `${geom.name} Z-up closed`).toBe(true);
      expect(mZ.consistentlyWound, `${geom.name} Z-up consistentlyWound`).toBe(true);
      expect(mZ.volume, `${geom.name} Z-up signedVolume > 0`).toBeGreaterThan(0);
      expect(mZ.boundaryEdges, `${geom.name} Z-up boundaryEdges`).toBe(0);
      expect(mZ.nonManifoldEdges, `${geom.name} Z-up nonManifoldEdges`).toBe(0);
      expect(mZ.degenerateTriangles, `${geom.name} Z-up degenerateTriangles`).toBe(0);
      expect(checkMeshInertia(geom.renderVertices!, geom.faces!).ok, `${geom.name} Z-up inertia`).toBe(true);

      const weldedY = weldByPosition(geom.vertices!, geom.faces!);
      const mY = analyzeMesh(weldedY.positions, weldedY.faces)!;
      expect(mY, `${geom.name} Y-up analyzeMesh`).not.toBeNull();
      expect(mY.closed, `${geom.name} Y-up closed`).toBe(true);
      expect(mY.consistentlyWound, `${geom.name} Y-up consistentlyWound`).toBe(true);
      expect(mY.volume, `${geom.name} Y-up signedVolume > 0`).toBeGreaterThan(0);
      expect(mY.volume).toBeCloseTo(mZ.volume, 7);

      const summary = meshIntegrity(geom);
      expect(summary.watertight, `${geom.name} summary watertight`).toBe(true);
      expect(summary.windingInverted, `${geom.name} windingInverted`).toBeUndefined();
      expect(summary.windingMixed, `${geom.name} windingMixed`).toBeUndefined();
    }
  });

  it('produces pure high-Q hollow quartz shell acoustics with Rayleigh 2.76x overtones and 3D bodyIr for all 3 bowls', () => {
    const c4 = crystalBowlsPreset.nodes.find((n) => n.id === 'c4_crystal_bowl')!;
    const g4 = crystalBowlsPreset.nodes.find((n) => n.id === 'g4_crystal_bowl')!;
    const d5 = crystalBowlsPreset.nodes.find((n) => n.id === 'd5_crystal_bowl')!;
    const d5Rig = crystalBowlsPreset.nodes.find((n) => n.id === 'd5_plinth_tapper_rig')!;
    const d5Mallet = d5Rig.children![0];

    const c4Prof = estimateBodyModes(c4, true);
    const g4Prof = estimateBodyModes(g4, true);
    const d5Prof = estimateBodyModes(d5, true);

    // Zero tunedPitchHz overrides — all 3 pitches emerge purely from 3D quartz shell geometry!
    expect(c4.tunedPitchHz).toBeUndefined();
    expect(g4.tunedPitchHz).toBeUndefined();
    expect(d5.tunedPitchHz).toBeUndefined();

    for (const [label, prof] of [
      ['C4', c4Prof],
      ['G4', g4Prof],
      ['D5', d5Prof],
    ] as const) {
      expect(prof.regime, `${label} regime`).toBe('plate');
      expect(prof.material.qualityQ, `${label} qualityQ`).toBeGreaterThanOrEqual(800);
      expect(prof.axisymShellModes?.length, `${label} 3D shell eigenmodes`).toBeGreaterThanOrEqual(3);
      expect(prof.overtoneRatio, `${label} Love-Kirchhoff (3,0)/(2,0) ratio`).toBeGreaterThan(2.05);
      expect(prof.overtoneRatio, `${label} Love-Kirchhoff (3,0)/(2,0) ratio`).toBeLessThan(2.85);
      expect(prof.bodyIr, `${label} bodyIr`).not.toBeNull();
      expect(prof.bodyIr!.length, `${label} bodyIr length`).toBeGreaterThan(512);
    }

    // Verify pure 3D Love-Kirchhoff open-fifth tuning within ~1 Hz of concert C4, G4, D5
    expect(Math.abs(c4Prof.fundamentalHz - 261.63)).toBeLessThan(1.5);
    expect(Math.abs(g4Prof.fundamentalHz - 392.0)).toBeLessThan(2.0);
    expect(Math.abs(d5Prof.fundamentalHz - 587.33)).toBeLessThan(2.5);

    // Verify soft silicone-ball tap on D5 produces a pure, luminous, long-sustaining fundamental
    const impact = resolveTwoBodyImpact(d5Prof, d5, {
      impulseNs: 0.035,
      strikerNode: d5Mallet,
      strikerGeomName: 'd5_tap_silicone_head',
      localPoint: [0.095, 0, 0.134],
    });
    expect(impact.voices.length).toBeGreaterThanOrEqual(1);
    expect(impact.voices[0].decaySec).toBeGreaterThanOrEqual(2.8);
    expect(impact.voices[0].gain).toBeGreaterThan(0.5);
    expect(impact.effectiveBrightness).toBeLessThan(0.55); // warm suede-wrapped hardwood tap, zero harsh glass clink
  });

  it('runs occasional staggered rubs on C4 & G4 (with clean rest pauses) and occasional taps on D5 in live MuJoCo', async () => {
    const c4Bowl = crystalBowlsPreset.nodes.find((n) => n.id === 'c4_crystal_bowl')!;
    const g4Bowl = crystalBowlsPreset.nodes.find((n) => n.id === 'g4_crystal_bowl')!;
    const d5Bowl = crystalBowlsPreset.nodes.find((n) => n.id === 'd5_crystal_bowl')!;
    const c4Rig = crystalBowlsPreset.nodes.find((n) => n.id === 'c4_plinth_rig')!;
    const g4Rig = crystalBowlsPreset.nodes.find((n) => n.id === 'g4_plinth_rig')!;
    const d5Rig = crystalBowlsPreset.nodes.find((n) => n.id === 'd5_plinth_tapper_rig')!;
    const c4Wand = c4Rig.children![0].children![0];
    const g4Wand = g4Rig.children![0].children![0];
    const d5Mallet = d5Rig.children![0];

    const c4Prof = estimateBodyModes(c4Bowl, true);
    const g4Prof = estimateBodyModes(g4Bowl, true);

    const sim = await simulate(crystalBowlsPreset);
    try {
      expect(sim.data.ncon).toBe(0);

      const c4Bid = sim.bodyId(c4Bowl.name);
      const g4Bid = sim.bodyId(g4Bowl.name);
      const d5Bid = sim.bodyId(d5Bowl.name);
      const c4WandBid = sim.bodyId(c4Wand.name);
      const g4WandBid = sim.bodyId(g4Wand.name);
      const d5MalletBid = sim.bodyId(d5Mallet.name);

      let c4RubContacts = 0;
      let c4RestContacts = 0;
      let g4EarlyRestContacts = 0;
      let g4RubContacts = 0;
      let g4LateRestContacts = 0;
      let d5Tap1Contacts = 0;
      let d5Tap2Contacts = 0;
      let d5IdleContacts = 0;

      let maxQC4 = -Infinity;
      let minQD5 = Infinity;
      let maxVOrbitC4 = 0;
      const dt = sim.model.opt.timestep;
      const totalSteps = Math.round(12.2 / dt);
      for (let s = 1; s <= totalSteps; s++) {
        sim.step(1);
        const t = sim.time();
        const qc4 = sim.jointPos('c4_radial_press');
        if (qc4 > maxQC4) maxQC4 = qc4;
        const qd5 = sim.jointPos('d5_tap_hinge');
        if (qd5 < minQD5) minQD5 = qd5;
        const vc4 = Math.abs(sim.jointVel('c4_orbit_hinge'));
        if (vc4 > maxVOrbitC4) maxVOrbitC4 = vc4;

        let hitC4 = false;
        let hitG4 = false;
        let hitD5 = false;

        const contactVec = sim.data.contact;
        try {
          const ncon = contactVec.size();
          for (let c = 0; c < ncon; c++) {
            const ct = contactVec.get(c);
            if (!ct) continue;
            try {
              const b1 = sim.model.geom_bodyid[ct.geom1];
              const b2 = sim.model.geom_bodyid[ct.geom2];
              if ((b1 === c4Bid && b2 === c4WandBid) || (b1 === c4WandBid && b2 === c4Bid)) hitC4 = true;
              if ((b1 === g4Bid && b2 === g4WandBid) || (b1 === g4WandBid && b2 === g4Bid)) hitG4 = true;
              if ((b1 === d5Bid && b2 === d5MalletBid) || (b1 === d5MalletBid && b2 === d5Bid)) hitD5 = true;
            } finally {
              ct.delete();
            }
          }
        } finally {
          contactVec.delete();
        }

        // C4: active 0.6..5.8 s, resting 6.5..12.0 s
        if (t >= 1.2 && t <= 5.2 && hitC4) c4RubContacts++;
        if (t >= 6.5 && t <= 12.0 && hitC4) c4RestContacts++;

        // G4: resting 0.0..4.8 s, active 5.2..10.6 s, resting 11.2..12.2 s
        if (t <= 4.8 && hitG4) g4EarlyRestContacts++;
        if (t >= 5.8 && t <= 10.0 && hitG4) g4RubContacts++;
        if (t >= 11.2 && t <= 12.2 && hitG4) g4LateRestContacts++;

        // D5: tapped around 3.2 s and 11.4 s, resting clear everywhere else
        if (t >= 3.15 && t <= 3.50 && hitD5) d5Tap1Contacts++;
        if (t >= 11.35 && t <= 11.70 && hitD5) d5Tap2Contacts++;
        if ((t < 3.0 || (t > 4.0 && t < 11.2)) && hitD5) d5IdleContacts++;
      }

      // Both rubbed bowls engage smoothly during their phrases AND disengage completely during rest pauses!
      expect(c4RubContacts).toBeGreaterThan(400);
      expect(c4RestContacts).toBe(0);
      expect(g4EarlyRestContacts).toBe(0);
      expect(g4RubContacts).toBeGreaterThan(400);
      expect(g4LateRestContacts).toBe(0);

      // D5 bowl receives clean isolated taps at t ~ 3.2 s and t ~ 11.4 s, with zero idle contact!
      expect(d5Tap1Contacts).toBeGreaterThan(0);
      expect(d5Tap2Contacts).toBeGreaterThan(0);
      expect(d5IdleContacts).toBe(0);

      // Verify pure crystal rim_singing solver output with long natural modal ring-out (releaseTauSec)
      const c4Voice = solveContactFrictionVoice(
        {
          nodeId: c4Bowl.id,
          otherNodeId: c4Wand.id,
          tangentSpeed: 0.205,
          rollSpeedMps: 0.015,
          normalForce: 1.65,
          muFriction: 0.34,
          rollingRatio: 0.07,
          circumferentialRub: 0.98,
          localPoint: [0.145, 0, 0.210],
          contactDurationSec: 1.2,
        },
        { primaryNode: c4Bowl, primaryProfile: c4Prof },
      );
      expect(c4Voice.active).toBe(true);
      expect(c4Voice.regime).toBe('rim_singing');
      expect(Math.abs(c4Voice.tonalFreqHz - 261.63)).toBeLessThan(1.5);
      expect(c4Voice.tonalDrive).toBeCloseTo(0.38, 2);
      expect(c4Voice.noiseGain).toBeLessThan(0.008); // silky low suede whisper
      expect(c4Voice.releaseTauSec).toBeGreaterThan(1.0); // long ethereal ring-out after wand lifts
      expect(c4Voice.rimPhysics?.modes.length).toBe(3);
      expect(c4Voice.rimPhysics?.modes[0].n).toBe(2);

      const g4Voice = solveContactFrictionVoice(
        {
          nodeId: g4Bowl.id,
          otherNodeId: g4Wand.id,
          tangentSpeed: 0.186,
          rollSpeedMps: 0.015,
          normalForce: 1.55,
          muFriction: 0.34,
          rollingRatio: 0.07,
          circumferentialRub: 0.98,
          localPoint: [0.118, 0, 0.173],
          contactDurationSec: 1.2,
        },
        { primaryNode: g4Bowl, primaryProfile: g4Prof },
      );
      expect(g4Voice.active).toBe(true);
      expect(g4Voice.regime).toBe('rim_singing');
      expect(Math.abs(g4Voice.tonalFreqHz - 392.0)).toBeLessThan(1.5);
      expect(g4Voice.releaseTauSec).toBeGreaterThan(0.8);
      expect(g4Voice.rimPhysics?.modes.length).toBe(3);
    } finally {
      sim.dispose();
    }
  }, 30000);

  it('self-excites pure crystal singing, revolves nodal shimmer, and rings out freely in public/rimSingingProcessor.js', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '../public/rimSingingProcessor.js'), 'utf8');
    type WorkletInstance = {
      port: { onmessage: ((e: { data: unknown }) => void) | null };
      process: (inputs: unknown[], outputs: Float32Array[][]) => boolean;
    };
    let ProcClass: (new () => WorkletInstance) | undefined;
    const sandbox = {
      sampleRate: 48000,
      AudioWorkletProcessor: class {
        port: { onmessage: ((e: { data: unknown }) => void) | null; postMessage: () => void } = {
          onmessage: null,
          postMessage() {},
        };
      },
      registerProcessor: (_name: string, cls: new () => WorkletInstance) => {
        ProcClass = cls;
      },
      Math,
      Number,
      Array,
      Int32Array,
      Float64Array,
      Float32Array,
      Object,
    };
    vm.runInNewContext(src, sandbox);
    expect(ProcClass).toBeDefined();

    const c4Bowl = crystalBowlsPreset.nodes.find((n) => n.id === 'c4_crystal_bowl')!;
    const c4Prof = estimateBodyModes(c4Bowl, true);
    const proc = new ProcClass!();
    proc.port.onmessage?.({
      data: {
        type: 'UPDATE',
        normalForceN: 1.65,
        slipSpeedMps: 0.205,
        rimRadiusM: 0.145,
        muFriction: 0.34,
        roughness: 0.06,
        modes: c4Prof.axisymShellModes!.slice(0, 3),
      },
    });

    const sr = 48000;
    const pcm = new Float32Array(Math.floor((sr * 4.5) / 128) * 128);
    const blk = new Float32Array(128);
    for (let pos = 0; pos < pcm.length; pos += 128) {
      if (pos === sr * 2.5) {
        proc.port.onmessage?.({ data: { type: 'RELEASE' } });
      }
      proc.process([], [[blk]]);
      pcm.set(blk, pos);
    }

    const stats = (t0: number, t1: number) => {
      const i0 = Math.floor(t0 * sr);
      const i1 = Math.floor(t1 * sr);
      let sumSq = 0;
      let peak = 0;
      for (let i = i0; i < i1; i++) {
        const v = pcm[i];
        sumSq += v * v;
        if (Math.abs(v) > peak) peak = Math.abs(v);
      }
      const rms = Math.sqrt(sumSq / (i1 - i0));
      return { rms, peak, cf: rms > 1e-9 ? peak / rms : 0 };
    };

    const steady = stats(1.4, 2.4);
    const ringOut = stats(3.5, 4.4);
    expect(steady.rms).toBeGreaterThan(0.05);
    expect(steady.cf).toBeLessThan(2.2); // pure smooth quartz waveform, no harsh buzz
    expect(ringOut.rms).toBeGreaterThan(0.03); // natural free modal ring-out 1–2 s after wand lifts

    // Verify synchronous SILENCE clears all ODE states immediately
    proc.port.onmessage?.({ data: { type: 'SILENCE' } });
    proc.process([], [[blk]]);
    let maxAfterSilence = 0;
    for (let i = 0; i < blk.length; i++) maxAfterSilence = Math.max(maxAfterSilence, Math.abs(blk[i]));
    expect(maxAfterSilence).toBe(0);
  });
});

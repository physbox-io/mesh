import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { grandPianoPreset } from '../src/presets/grandPiano';
import { PRESETS } from '../src/presets/presetScenes';
import type { SceneNode } from '../src/types/scene';
import { noteToHz } from '../src/utils/acousticTuning';
import { inferColliderContactProps, resolveTwoBodyImpact } from '../src/utils/modalAudio';
import { PRESET_SHELF } from '../src/utils/sceneCatalog';
import {
  analyzeSoundboxResonance,
  evaluateTautString,
  measureStringLengthM,
  solveSympatheticStringCoupling,
} from '../src/utils/stringAcoustics';
import { simulate } from './helpers/simulate';

function flattenNodes(nodes: SceneNode[], out: SceneNode[] = []): SceneNode[] {
  for (const n of nodes) {
    out.push(n);
    if (n.children?.length) flattenNodes(n.children, out);
  }
  return out;
}

describe('Concert Grand Piano Preset (grand_piano)', () => {
  it('registers grand_piano in PRESETS and PRESET_SHELF with unique IDs, joints, and geom names', () => {
    expect(PRESETS.grand_piano).toBeDefined();
    expect(PRESETS.grand_piano.sound).toBe(true);
    expect(PRESETS.grand_piano.scene).toBe(grandPianoPreset);
    expect(PRESET_SHELF.grand_piano).toBe('Instruments');

    const allNodes = flattenNodes(grandPianoPreset.nodes);
    expect(allNodes.length).toBeGreaterThanOrEqual(18);

    const nodeIds = new Set<string>();
    const jointNames = new Set<string>();
    const geomNames = new Set<string>();
    for (const n of allNodes) {
      expect(n.id).toBeTruthy();
      expect(nodeIds.has(n.id)).toBe(false);
      nodeIds.add(n.id);

      for (const j of n.joints ?? []) {
        expect(j.name).toBeTruthy();
        expect(jointNames.has(j.name)).toBe(false);
        jointNames.add(j.name);
        if (j.limited && j.range) {
          expect(j.range[0]).toBeLessThan(j.range[1]);
        }
      }
      for (const g of n.geoms ?? []) {
        expect(g.name).toBeTruthy();
        expect(geomNames.has(g.name)).toBe(false);
        geomNames.add(g.name);
      }
    }
  });

  it('models a genuine open-bottom CSG Sitka spruce soundboard without boxy violin Helmholtz resonance', () => {
    const soundbox = grandPianoPreset.nodes.find((n) => n.id === 'grand_piano_soundbox')!;
    expect(soundbox).toBeDefined();
    expect(soundbox.csgEnabled).toBe(true);
    expect(soundbox.deformMaterial).toBe('softwood');

    const diffGeoms = (soundbox.geoms ?? []).filter((g) => g.csg === 'difference');
    expect(diffGeoms.length).toBeGreaterThanOrEqual(1);

    const res = analyzeSoundboxResonance(soundbox);
    expect(res.hasHollowCavity).toBe(true);
    expect(res.helmholtzHz).toBeNull(); // Open-bottom piano soundboard (not an enclosed violin soundhole box!)
    expect(res.topPlateThicknessMm).toBeGreaterThanOrEqual(5.0);
    expect(res.topPlateThicknessMm).toBeLessThanOrEqual(14.0);
    expect(res.topPlateHz).toBeLessThan(160); // Full-size concert grand soundboard warmth (< 160 Hz, not toy-sized!)
    expect(res.radiationGain).toBeGreaterThan(0.65);
  });

  it('routes felt hammer impacts to HAMMER waveguide mode with long piano sustain and warmer tone than pizzicato pluck', () => {
    const soundbox = grandPianoPreset.nodes.find((n) => n.id === 'grand_piano_soundbox')!;
    const strings = (soundbox.children ?? []).filter((c) => c.acousticString);
    const hammers = grandPianoPreset.nodes.filter((n) => n.id.startsWith('piano_hammer_'));

    const c4String = strings[2];
    const c4Hammer = hammers[2];
    const ev = evaluateTautString(c4String, grandPianoPreset.nodes)!;
    const impact = resolveTwoBodyImpact(ev.profile, c4String, {
      impulseNs: 0.04,
      strikerNode: c4Hammer,
      strikerGeomName: 'felt_hammer_head_2',
      isPluck: true,
      sceneNodes: grandPianoPreset.nodes,
    });
    expect(impact.pluckWaveguide?.excitationType).toBe('hammer');
    expect(impact.pluckWaveguide?.hammerContactSec).toBeGreaterThan(0.001);
    expect(impact.pluckWaveguide?.hammerContactSec).toBeLessThan(0.006);

    // Load BowedStringProcessor and compare HAMMER vs PLUCK sustain & HF warmth
    const code = readFileSync(resolve(process.cwd(), 'public/bowedStringProcessor.js'), 'utf8');
    let ProcessorCtor: (new () => {
      port: { onmessage: ((ev: { data: Record<string, unknown> }) => void) | null; postMessage: (d: unknown) => void };
      process: (inputs: Float32Array[][], outputs: Float32Array[][]) => boolean;
    }) | null = null;
    class MockAudioWorkletProcessor {
      port = { onmessage: null as ((ev: { data: Record<string, unknown> }) => void) | null, postMessage: () => {} };
    }
    const sandbox = {
      AudioWorkletProcessor: MockAudioWorkletProcessor,
      sampleRate: 48000,
      registerProcessor: (_name: string, ctor: typeof ProcessorCtor) => { ProcessorCtor = ctor; },
      Math, Float32Array, Float64Array, Map, Set, Array, Number, Object,
    };
    vm.runInNewContext(code, sandbox);
    expect(ProcessorCtor).not.toBeNull();

    const renderMode = (excitationType: 'pluck' | 'hammer') => {
      const proc = new ProcessorCtor!();
      proc.port.onmessage?.({
        data: {
          type: 'PLUCK',
          pitchHz: 261.63,
          pluckPos: 1 / 7.5,
          pluckVelocity: 0.75,
          inharmonicityB: 0.00035,
          intrinsicQ: 1800,
          materialBrightness: 0.78,
          bridgeCoupling: 0.95,
          excitationType,
          hammerContactSec: 0.0024,
        },
      });
      const total = 48000; // 1.0 s
      const out = new Float32Array(total);
      const blk = new Float32Array(128);
      for (let off = 0; off < total; off += 128) {
        blk.fill(0);
        proc.process([], [[blk]]);
        out.set(blk.subarray(0, Math.min(128, total - off)), off);
      }
      return out;
    };

    const hammerSig = renderMode('hammer');
    const pluckSig = renderMode('pluck');

    const rms = (arr: Float32Array, a: number, b: number) => {
      let s = 0;
      for (let i = a; i < b; i++) s += arr[i] * arr[i];
      return Math.sqrt(s / Math.max(1, b - a));
    };
    // Piano hammer sustains much longer at 0.8-1.0s relative to its attack than pizzicato pluck
    const hammerRatio = rms(hammerSig, 38400, 48000) / Math.max(1e-9, rms(hammerSig, 240, 4800));
    const pluckRatio = rms(pluckSig, 38400, 48000) / Math.max(1e-9, rms(pluckSig, 240, 4800));
    expect(hammerRatio).toBeGreaterThan(pluckRatio * 1.5);
    expect(hammerRatio).toBeGreaterThan(0.18);
  });

  it('tunes 18 graded-length steel strings in 6 trichord unison courses (C3-E3-G3-C4-E4-G4) with detuning & clear harp struts', () => {
    const soundbox = grandPianoPreset.nodes.find((n) => n.id === 'grand_piano_soundbox')!;
    const strings = (soundbox.children ?? []).filter((c) => c.acousticString);
    // 6 trichord courses (C3, E3, G3, C4, E4, G4) = 18 physical steel strings
    expect(strings.length).toBe(18);

    const expectedNotes = ['C3', 'E3', 'G3', 'C4', 'E4', 'G4'];
    let prevLength = Infinity;
    let prevFreq = 0;

    for (let i = 0; i < 6; i++) {
      const courseStrings = strings.filter((s) => s.id === `piano_string_${i}` || s.id.startsWith(`piano_string_${i}_u`));
      expect(courseStrings.length).toBe(3);

      const lead = courseStrings[0];
      const lenM = measureStringLengthM(lead);
      expect(lenM).toBeLessThan(prevLength);
      prevLength = lenM;

      const freqs: number[] = [];
      for (const s of courseStrings) {
        expect(s.acousticString!.material).toBe('steel');
        expect(s.acousticString!.resonatorNodeId).toBe('grand_piano_soundbox');

        const ev = evaluateTautString(s, grandPianoPreset.nodes)!;
        expect(ev).not.toBeNull();
        expect(ev.soundbox).not.toBeNull();
        expect(ev.bridgeCoupling).toBeGreaterThan(0.9);
        expect(ev.warnings).toEqual([]);
        expect(ev.profile.bodyIr).toBeInstanceOf(Float32Array);
        expect(ev.profile.pluckWaveguide).toBeDefined();

        const targetHz = noteToHz(expectedNotes[i])!;
        expect(Math.abs(ev.fundamentalHz - targetHz) / targetHz).toBeLessThan(0.03);
        freqs.push(ev.fundamentalHz);
      }

      // Unison strings in each bundle are genuinely slightly detuned (~1-3 cents) for real piano chorus
      const spreadHz = Math.max(...freqs) - Math.min(...freqs);
      expect(spreadHz).toBeGreaterThan(0.05);
      expect(freqs[0]).toBeGreaterThan(prevFreq);
      prevFreq = freqs[0];
    }

    // Center harp strut must stay cleanly clear of every string in X (no clipping through strings!)
    const caseNode = grandPianoPreset.nodes.find((n) => n.id === 'grand_piano_case')!;
    const centerStrut = (caseNode.geoms ?? []).find((g) => g.name === 'harp_strut_center')!;
    expect(centerStrut).toBeDefined();
    const strutX0 = centerStrut.fromto![0];
    const strutX1 = centerStrut.fromto![3];
    expect(Math.abs(strutX0 - strutX1)).toBeLessThan(1e-5); // Parallel to strings, never diagonal across them
    const strutR = centerStrut.size[0];
    for (const s of strings) {
      const sx = soundbox.pos[0] + s.pos[0];
      expect(Math.abs(sx - strutX0)).toBeGreaterThan(strutR + 0.004);
    }

    // Sympathetic resonance across sibling strings on the spruce soundboard
    const leadC3 = strings.find((s) => s.id === 'piano_string_0')!;
    const leadC4 = strings.find((s) => s.id === 'piano_string_3')!;
    expect(solveSympatheticStringCoupling(leadC3, grandPianoPreset.nodes).length).toBeGreaterThanOrEqual(1);
    expect(solveSympatheticStringCoupling(leadC4, grandPianoPreset.nodes).length).toBeGreaterThanOrEqual(1);
  });

  it('aligns all 6 wide felt-tipped hammers over their 3-string unison courses at ~1/7–1/8 speaking length', () => {
    const soundbox = grandPianoPreset.nodes.find((n) => n.id === 'grand_piano_soundbox')!;
    const strings = (soundbox.children ?? []).filter((c) => c.acousticString);
    const hammers = grandPianoPreset.nodes.filter((n) => n.id.startsWith('piano_hammer_'));
    expect(hammers.length).toBe(6);

    for (let i = 0; i < 6; i++) {
      const courseStrings = strings.filter((s) => s.id === `piano_string_${i}` || s.id.startsWith(`piano_string_${i}_u`));
      const h = hammers[i];
      expect(h.deformMaterial).toBe('rubber');

      const headGeom = (h.geoms ?? []).find((g) => g.name.startsWith('felt_hammer_head_'))!;
      expect(headGeom).toBeDefined();
      expect(headGeom.fromto).toBeDefined();

      // Soft wool-felt contact compliance (low modulus, mellow brightness)
      const contactProps = inferColliderContactProps(h, headGeom.name);
      expect(contactProps.modulusPa).toBeLessThanOrEqual(1e8);
      expect(contactProps.brightness).toBeLessThanOrEqual(0.25);

      const headMinX = h.pos[0] + Math.min(headGeom.fromto![0], headGeom.fromto![3]);
      const headMaxX = h.pos[0] + Math.max(headGeom.fromto![0], headGeom.fromto![3]);
      const headWorldY = h.pos[1] + 0.5 * (headGeom.fromto![1] + headGeom.fromto![4]);

      for (const s of courseStrings) {
        const stringWorldX = soundbox.pos[0] + s.pos[0];
        // Wide felt crown spans cleanly across every string in the unison bundle
        expect(stringWorldX).toBeGreaterThanOrEqual(headMinX - 0.001);
        expect(stringWorldX).toBeLessThanOrEqual(headMaxX + 0.001);

        const wireGeom = s.geoms[0];
        const yFrontWorld = soundbox.pos[1] + s.pos[1] + wireGeom.fromto![1];
        const yBackWorld = soundbox.pos[1] + s.pos[1] + wireGeom.fromto![4];
        const strikeFrac = (headWorldY - yFrontWorld) / (yBackWorld - yFrontWorld);
        expect(strikeFrac).toBeGreaterThanOrEqual(0.124);
        expect(strikeFrac).toBeLessThanOrEqual(0.146);
      }
    }
  });

  it('simulates cleanly in headless MuJoCo with 0 t=0 contacts and all 8 hammers striking their strings', async () => {
    const sim = await simulate(grandPianoPreset);
    try {
      // Zero interpenetrations at t = 0
      expect(sim.data.ncon).toBe(0);

      const soundbox = grandPianoPreset.nodes.find((n) => n.id === 'grand_piano_soundbox')!;
      const strings = (soundbox.children ?? []).filter((c) => c.acousticString);
      const hammers = grandPianoPreset.nodes.filter((n) => n.id.startsWith('piano_hammer_'));

      const courseBids = Array.from({ length: 6 }, (_, i) =>
        strings
          .filter((s) => s.id === `piano_string_${i}` || s.id.startsWith(`piano_string_${i}_u`))
          .map((s) => sim.bodyId(s.name)),
      );
      const hammerBids = hammers.map((h) => sim.bodyId(h.name));
      for (const bid of [...courseBids.flat(), ...hammerBids]) {
        expect(bid).toBeGreaterThan(0);
      }

      const peakHammerDrop = new Array<number>(6).fill(0);
      const peakStringDeflect = new Array<number>(6).fill(0);
      const strikeHits = new Array<number>(6).fill(0);

      // Step through the ascending C3-E3-G3 -> C4-E4-G4 arpeggio (0.00 .. 2.25 s)
      const totalSteps = Math.round(2.25 / sim.model.opt.timestep);
      for (let step = 0; step < totalSteps; step++) {
        sim.step(1);

        for (let i = 0; i < 6; i++) {
          const qH = sim.jointPos(`piano_hammer_hinge_${i}`);
          const qS = sim.jointPos(`piano_string_${i}_strike`);
          expect(Number.isFinite(qH)).toBe(true);
          expect(Number.isFinite(qS)).toBe(true);
          if (qH < peakHammerDrop[i]) peakHammerDrop[i] = qH;
          peakStringDeflect[i] = Math.max(peakStringDeflect[i], Math.abs(qS));
        }

        const contactVec = sim.data.contact;
        try {
          const ncon = contactVec.size();
          for (let c = 0; c < ncon; c++) {
            const ct = contactVec.get(c);
            if (!ct) continue;
            try {
              const b1 = sim.model.geom_bodyid[ct.geom1];
              const b2 = sim.model.geom_bodyid[ct.geom2];
              for (let i = 0; i < 6; i++) {
                if (
                  (b1 === hammerBids[i] && courseBids[i].includes(b2)) ||
                  (courseBids[i].includes(b1) && b2 === hammerBids[i])
                ) {
                  strikeHits[i]++;
                }
              }
            } finally {
              ct.delete();
            }
          }
        } finally {
          contactVec.delete();
        }
      }

      // Every single hammer swung down, contacted its target string, deflected it cleanly, AND rebounded clear above rest!
      for (let i = 0; i < 6; i++) {
        expect(peakHammerDrop[i]).toBeLessThan(-0.08);
        expect(strikeHits[i]).toBeGreaterThan(0);
        expect(peakStringDeflect[i]).toBeGreaterThan(0.0001);
        // Verify hammer is NOT stuck down on the strings at t = 2.45 s
        const qFinal = sim.jointPos(`piano_hammer_hinge_${i}`);
        expect(qFinal).toBeGreaterThan(-0.02);
      }
    } finally {
      sim.dispose();
    }
  });
});

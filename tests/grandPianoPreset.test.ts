import { describe, expect, it } from 'vitest';
import { grandPianoPreset } from '../src/presets/grandPiano';
import { PRESETS } from '../src/presets/presetScenes';
import type { SceneNode } from '../src/types/scene';
import { noteToHz } from '../src/utils/acousticTuning';
import { inferColliderContactProps } from '../src/utils/modalAudio';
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

  it('models a genuine CSG hollow Sitka spruce soundbox with belly port & Helmholtz resonance', () => {
    const soundbox = grandPianoPreset.nodes.find((n) => n.id === 'grand_piano_soundbox')!;
    expect(soundbox).toBeDefined();
    expect(soundbox.csgEnabled).toBe(true);
    expect(soundbox.deformMaterial).toBe('softwood');

    const diffGeoms = (soundbox.geoms ?? []).filter((g) => g.csg === 'difference');
    expect(diffGeoms.length).toBeGreaterThanOrEqual(2);

    const res = analyzeSoundboxResonance(soundbox);
    expect(res.hasHollowCavity).toBe(true);
    expect(res.cavityVolumeLitres).toBeGreaterThan(2.5);
    expect(res.portCount).toBeGreaterThanOrEqual(1);
    expect(res.helmholtzHz).not.toBeNull();
    expect(res.helmholtzHz!).toBeGreaterThan(80);
    expect(res.helmholtzHz!).toBeLessThan(300);
    expect(res.topPlateThicknessMm).toBeGreaterThanOrEqual(3.0);
    expect(res.topPlateThicknessMm).toBeLessThanOrEqual(6.0);
    expect(res.radiationGain).toBeGreaterThan(1.0);
  });

  it('tunes 8 graded-length steel strings coupled to the spruce soundboard with monotonic ascending pitches & sympathetic resonance', () => {
    const soundbox = grandPianoPreset.nodes.find((n) => n.id === 'grand_piano_soundbox')!;
    const strings = (soundbox.children ?? []).filter((c) => c.acousticString);
    expect(strings.length).toBe(8);

    const expectedNotes = ['C3', 'G3', 'C4', 'E4', 'G4', 'B4', 'D5', 'G5'];
    let prevLength = Infinity;
    let prevFreq = 0;

    for (let i = 0; i < strings.length; i++) {
      const s = strings[i];
      expect(s.acousticString!.material).toBe('steel');
      expect(s.acousticString!.resonatorNodeId).toBe('grand_piano_soundbox');

      const lenM = measureStringLengthM(s);
      expect(lenM).toBeLessThan(prevLength);
      prevLength = lenM;

      const ev = evaluateTautString(s, grandPianoPreset.nodes)!;
      expect(ev).not.toBeNull();
      expect(ev.soundbox).not.toBeNull();
      expect(ev.bridgeCoupling).toBeGreaterThan(0.9);
      expect(ev.warnings).toEqual([]);
      expect(ev.profile.bodyIr).toBeInstanceOf(Float32Array);
      expect(ev.profile.pluckWaveguide).toBeDefined();

      const targetHz = noteToHz(expectedNotes[i])!;
      expect(Math.abs(ev.fundamentalHz - targetHz) / targetHz).toBeLessThan(0.03);
      expect(ev.fundamentalHz).toBeGreaterThan(prevFreq);
      prevFreq = ev.fundamentalHz;
    }

    // Striking bass C3 excites sympathetic octave/fifth harmonics on sibling strings across the spruce soundboard
    const sympTargets = solveSympatheticStringCoupling(strings[0], grandPianoPreset.nodes);
    expect(sympTargets.length).toBeGreaterThanOrEqual(2);
  });

  it('aligns all 8 hinged felt-tipped hammers to ~1/7–1/8 of each string speaking length', () => {
    const soundbox = grandPianoPreset.nodes.find((n) => n.id === 'grand_piano_soundbox')!;
    const strings = (soundbox.children ?? []).filter((c) => c.acousticString);
    const hammers = grandPianoPreset.nodes.filter((n) => n.id.startsWith('piano_hammer_'));
    expect(hammers.length).toBe(8);

    for (let i = 0; i < strings.length; i++) {
      const s = strings[i];
      const h = hammers[i];
      expect(h.deformMaterial).toBe('rubber');

      const headGeom = (h.geoms ?? []).find((g) => g.name.startsWith('felt_hammer_head_'))!;
      expect(headGeom).toBeDefined();

      // Soft wool-felt contact compliance (low modulus, mellow brightness)
      const contactProps = inferColliderContactProps(h, headGeom.name);
      expect(contactProps.modulusPa).toBeLessThanOrEqual(1e8);
      expect(contactProps.brightness).toBeLessThanOrEqual(0.25);

      // World X alignment between hammer head and string
      const headWorldX = h.pos[0] + (headGeom.pos?.[0] ?? 0);
      const stringWorldX = soundbox.pos[0] + s.pos[0];
      expect(Math.abs(headWorldX - stringWorldX)).toBeLessThan(0.001);

      // Strike fraction along string speaking length: ~1/7–1/8 (0.125..0.145)
      const wireGeom = s.geoms[0];
      const yFrontWorld = soundbox.pos[1] + s.pos[1] + wireGeom.fromto![1];
      const yBackWorld = soundbox.pos[1] + s.pos[1] + wireGeom.fromto![4];
      const headWorldY = h.pos[1] + (headGeom.pos?.[1] ?? 0);
      const strikeFrac = (headWorldY - yFrontWorld) / (yBackWorld - yFrontWorld);
      expect(strikeFrac).toBeGreaterThanOrEqual(0.124);
      expect(strikeFrac).toBeLessThanOrEqual(0.146);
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

      const stringBids = strings.map((s) => sim.bodyId(s.name));
      const hammerBids = hammers.map((h) => sim.bodyId(h.name));
      for (const bid of [...stringBids, ...hammerBids]) {
        expect(bid).toBeGreaterThan(0);
      }

      const peakHammerDrop = new Array<number>(8).fill(0);
      const peakStringDeflect = new Array<number>(8).fill(0);
      const strikeHits = new Array<number>(8).fill(0);

      // Step through the full rising Cmaj9 arpeggio (0.00 .. 2.15 s)
      const totalSteps = Math.round(2.15 / sim.model.opt.timestep);
      for (let step = 0; step < totalSteps; step++) {
        sim.step(1);

        for (let i = 0; i < 8; i++) {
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
              for (let i = 0; i < 8; i++) {
                if (
                  (b1 === hammerBids[i] && b2 === stringBids[i]) ||
                  (b1 === stringBids[i] && b2 === hammerBids[i])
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

      // Every single hammer swung down, contacted its target string, and deflected it cleanly!
      for (let i = 0; i < 8; i++) {
        expect(peakHammerDrop[i]).toBeLessThan(-0.08);
        expect(strikeHits[i]).toBeGreaterThan(0);
        expect(peakStringDeflect[i]).toBeGreaterThan(0.0001);
      }
    } finally {
      sim.dispose();
    }
  });
});

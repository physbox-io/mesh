import { describe, expect, it } from 'vitest';
import { ceramicOcarinaPreset } from '../src/presets/ceramicOcarina';
import { concertGuitarPreset } from '../src/presets/concertGuitar';
import { PRESETS } from '../src/presets/presetScenes';
import { tuningForkC4Preset } from '../src/presets/tuningForkC4';
import {
  clearTetFemModalCache,
  evaluateTetFemEligibility,
  solve3DTetFemModes,
} from '../src/utils/acoustics/tetFemModal';
import { noteToHz } from '../src/utils/acousticTuning';
import { makePresetNoteCard } from '../src/utils/noteCards';
import { PRESET_SHELF } from '../src/utils/sceneCatalog';
import { analyze3DSolidCrossSections } from '../src/utils/solidAcoustics3D';
import { evaluateTautString } from '../src/utils/stringAcoustics';
import { extractBoreWaveguide } from '../src/utils/windAcoustics';
import { simulate } from './helpers/simulate';

describe('Tier 1 Acoustics Showcase Presets', () => {
  it('registers tuning_fork_c4, concert_guitar, and ceramic_ocarina on shelf "Instruments" with note cards', () => {
    for (const id of ['tuning_fork_c4', 'concert_guitar', 'ceramic_ocarina'] as const) {
      expect(PRESETS[id]).toBeDefined();
      expect(PRESETS[id].scene.nodes.length).toBeGreaterThan(0);
      expect(PRESET_SHELF[id]).toBe('Instruments');
      const card = makePresetNoteCard(id);
      expect(card).not.toBeNull();
      expect(card!.markdown).toMatch(/^#\s+/);
      expect(card!.markdown).toContain('## Try it');
    }
  });

  it('tuning_fork_c4: solves Middle C (261.63 Hz) via 3D Tet-FEM, compiles with 0 t=0 contacts, and strikes the tine cleanly', async () => {
    clearTetFemModalCache();
    const fork = tuningForkC4Preset.nodes.find((n) => n.id === 'steel_tuning_fork')!;
    const box = tuningForkC4Preset.nodes.find((n) => n.id === 'fork_resonance_box')!;
    expect(fork).toBeDefined();
    expect(box).toBeDefined();

    const solid = analyze3DSolidCrossSections(fork);
    const elig = evaluateTetFemEligibility(fork, solid);
    expect(elig.eligible).toBe(true);
    expect(elig.reason).toBe('multi_geom_solid');

    const fem = solve3DTetFemModes(
      fork,
      { modulusGPa: 200, density: 7850, poissonRatio: 0.29, qualityQ: 950 },
      { noCache: true },
    );
    expect(fem).not.toBeNull();
    expect(fem!.frequenciesHz.length).toBeGreaterThanOrEqual(4);

    // Check fundamental frequency vs Middle C (C4 = 261.63 Hz)
    const c4Hz = noteToHz('C4')!;
    const f0 = fem!.frequenciesHz[0];
    expect(Math.abs(f0 - c4Hz) / c4Hz).toBeLessThan(0.02);

    // Headless MuJoCo check: 0 t=0 contacts, mallet swings and strikes the fork
    const sim = await simulate(tuningForkC4Preset);
    try {
      expect(sim.data.ncon).toBe(0);
      const forkBid = sim.bodyId(fork.name);
      const malletBid = sim.bodyId('Rubber Striker Mallet');
      expect(forkBid).toBeGreaterThan(0);
      expect(malletBid).toBeGreaterThan(0);

      let strikeContacts = 0;
      let maxSwing = 0;
      const totalSteps = Math.round(0.6 / sim.model.opt.timestep);
      for (let s = 0; s < totalSteps; s++) {
        sim.step(1);
        maxSwing = Math.max(maxSwing, Math.abs(sim.jointPos('mallet_swing')));
        const contactVec = sim.data.contact;
        try {
          const ncon = contactVec.size();
          for (let c = 0; c < ncon; c++) {
            const ct = contactVec.get(c);
            if (!ct) continue;
            try {
              const b1 = sim.model.geom_bodyid[ct.geom1];
              const b2 = sim.model.geom_bodyid[ct.geom2];
              if ((b1 === forkBid && b2 === malletBid) || (b1 === malletBid && b2 === forkBid)) {
                strikeContacts++;
                break;
              }
            } finally {
              ct.delete();
            }
          }
        } finally {
          contactVec.delete();
        }
      }
      expect(maxSwing).toBeGreaterThan(0.15);
      expect(strikeContacts).toBeGreaterThan(0);
    } finally {
      sim.dispose();
    }
  });

  it('concert_guitar: evaluates 6 standard-tuned plucked waveguide strings coupled to spruce soundbox with 0 t=0 contacts', async () => {
    const soundbox = concertGuitarPreset.nodes.find((n) => n.id === 'guitar_soundbox')!;
    const strings = (soundbox.children ?? []).filter((c) => c.acousticString);
    expect(strings.length).toBe(6);

    const expectedNotes = ['E2', 'A2', 'D3', 'G3', 'B3', 'E4'];
    for (let i = 0; i < strings.length; i++) {
      const ev = evaluateTautString(strings[i], concertGuitarPreset.nodes);
      expect(ev).not.toBeNull();
      const targetHz = noteToHz(expectedNotes[i])!;
      expect(Math.abs(ev!.fundamentalHz - targetHz) / targetHz).toBeLessThan(0.03);
      expect(ev!.profile.pluckWaveguide).toBeDefined();
      expect(ev!.profile.pluckWaveguide!.actionHeightMm).toBeGreaterThan(0.8);
      expect(ev!.profile.bodyIr).toBeInstanceOf(Float32Array);
    }

    const sim = await simulate(concertGuitarPreset);
    try {
      expect(sim.data.ncon).toBe(0);
      let maxSweep = 0;
      const totalSteps = Math.round(0.8 / sim.model.opt.timestep);
      for (let s = 0; s < totalSteps; s++) {
        sim.step(1);
        maxSweep = Math.max(maxSweep, Math.abs(sim.jointPos('guitar_pick_sweep')));
      }
      expect(maxSweep).toBeGreaterThan(0.05);
    } finally {
      sim.dispose();
    }
  });

  it('ceramic_ocarina: activates 3D reflection-function wind mode with live fingerhole pitch shifts and 0 t=0 contacts', async () => {
    const ocarina = ceramicOcarinaPreset.nodes.find((n) => n.id === 'ceramic_ocarina')!;
    expect(ocarina).toBeDefined();

    const closedBore = extractBoreWaveguide(ocarina, {})!;
    const openBore = extractBoreWaveguide(ocarina, {
      oca_hole_1: 0.0075,
      oca_hole_2: 0.0075,
      oca_hole_3: 0.0075,
      oca_hole_4: 0.0075,
    })!;

    expect(closedBore.boreMode).toBe('reflection');
    expect(closedBore.nonTubularKind).toBe('globular_cavity');
    expect(closedBore.reflectionIr).toBeInstanceOf(Float32Array);
    expect(closedBore.reflectionIr!.length).toBe(512);
    expect(openBore.boreMode).toBe('reflection');
    expect(openBore.resonantModesHz[0]).toBeGreaterThan(closedBore.resonantModesHz[0] * 1.35);

    const sim = await simulate(ceramicOcarinaPreset);
    try {
      expect(sim.data.ncon).toBe(0);
      let maxPadLift = 0;
      const totalSteps = Math.round(1.2 / sim.model.opt.timestep);
      for (let s = 0; s < totalSteps; s++) {
        sim.step(1);
        maxPadLift = Math.max(maxPadLift, Math.abs(sim.jointPos('oca_hole_4')));
      }
      expect(maxPadLift).toBeGreaterThan(0.004);
    } finally {
      sim.dispose();
    }
  });
});

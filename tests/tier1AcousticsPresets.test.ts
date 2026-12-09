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
import { estimateBodyModes, resolveTwoBodyImpact } from '../src/utils/modalAudio';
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

    // Verify full impact synthesis rings strongly at Middle C (not a dull thud) and couples to the spruce box IR
    const malletStand = tuningForkC4Preset.nodes.find((n) => n.id === 'fork_mallet_stand')!;
    const mallet = malletStand.children![0];
    // Populate cache with the exact eligibility options that estimateBodyModes uses
    solve3DTetFemModes(
      fork,
      { modulusGPa: 200, density: 7850, qualityQ: 950 },
      { nModes: elig.nModes, targetVoxels: elig.targetVoxels, maxVoxels: elig.maxVoxels },
    );
    const forkProfile = estimateBodyModes(fork, true, tuningForkC4Preset.nodes);
    expect(forkProfile.tetFemResult).toBeDefined();
    const hit = resolveTwoBodyImpact(forkProfile, fork, {
      impulseNs: 0.05,
      strikerNode: mallet,
      localPoint: [0.0156, 0, 0.21],
      sceneNodes: tuningForkC4Preset.nodes,
    });
    expect(hit.radiationScale).toBeGreaterThan(0.75);
    expect(hit.voices.length).toBeGreaterThanOrEqual(2);
    expect(Math.abs(hit.voices[0].freqHz - c4Hz) / c4Hz).toBeLessThan(0.02);
    expect(hit.voices[0].gain).toBeGreaterThan(0.25);
    expect(hit.voices[0].decaySec).toBeGreaterThan(4.5);
    expect(hit.bodyIr).toBeInstanceOf(Float32Array);

    // Headless MuJoCo check: 0 t=0 contacts, mallet swings and strikes the fork
    const sim = await simulate(tuningForkC4Preset);
    try {
      expect(sim.data.ncon).toBe(0);
      const forkBid = sim.bodyId(fork.name);
      const malletBid = sim.bodyId('Rosewood Striker Mallet');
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

  it('ceramic_ocarina: has real CSG hollow cavity & fingerholes, activates 3D reflection-function wind mode with live pitch shifts and 0 t=0 contacts', async () => {
    const ocarina = ceramicOcarinaPreset.nodes.find((n) => n.id === 'ceramic_ocarina')!;
    expect(ocarina).toBeDefined();
    expect(ocarina.csgEnabled).toBe(true);
    const diffGeoms = (ocarina.geoms ?? []).filter((g) => g.csg === 'difference');
    expect(diffGeoms.some((g) => g.name === 'ocarina_air_cavity')).toBe(true);
    expect(diffGeoms.filter((g) => g.name?.startsWith('fingerhole_')).length).toBe(4);
    expect(diffGeoms.some((g) => g.name === 'labium_window')).toBe(true);

    // Check all 5 fingering states (0..4 open holes) for monotonic, accurate pitch (no weirdly deep drops)
    const patterns = [
      {},
      { oca_hole_4: 0.0095 },
      { oca_hole_3: 0.0095, oca_hole_4: 0.0095 },
      { oca_hole_2: 0.0095, oca_hole_3: 0.0095, oca_hole_4: 0.0095 },
      { oca_hole_1: 0.0095, oca_hole_2: 0.0095, oca_hole_3: 0.0095, oca_hole_4: 0.0095 },
    ];
    const bores = patterns.map((p) => extractBoreWaveguide(ocarina, p)!);
    for (let i = 0; i < bores.length; i++) {
      expect(bores[i].boreMode).toBe('reflection');
      expect(bores[i].breachFactor ?? 0).toBe(0);
      expect(bores[i].resonantModesHz[0]).toBeGreaterThanOrEqual(420);
      expect(bores[i].resonantModesHz[0]).toBeLessThanOrEqual(1100);
      if (i > 0) {
        expect(bores[i].resonantModesHz[0]).toBeGreaterThan(bores[i - 1].resonantModesHz[0] * 1.03);
      }
    }
    const closedBore = bores[0];
    const oneOpenBore = bores[1];
    const openBore = bores[4];

    expect(closedBore.boreMode).toBe('reflection');
    expect(closedBore.nonTubularKind).toBe('globular_cavity');
    expect(closedBore.reflectionIr).toBeInstanceOf(Float32Array);
    expect(closedBore.reflectionIr!.length).toBe(512);
    // All-closed root must sit cleanly in soprano ocarina register (>= 420 Hz) with smooth step to 1st open hole
    expect(closedBore.resonantModesHz[0]).toBeGreaterThanOrEqual(420);
    expect(oneOpenBore.resonantModesHz[0]).toBeGreaterThan(closedBore.resonantModesHz[0] * 1.05);
    expect(oneOpenBore.resonantModesHz[0]).toBeLessThan(closedBore.resonantModesHz[0] * 1.45);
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

import { describe, expect, it } from 'vitest';
import { markTreePreset } from '../src/presets/markTree';
import { PRESETS } from '../src/presets/presetScenes';
import { estimateBodyModes, resolveTwoBodyImpact } from '../src/utils/modalAudio';
import { makePresetNoteCard } from '../src/utils/noteCards';
import { PRESET_SHELF } from '../src/utils/sceneCatalog';
import { simulate } from './helpers/simulate';

describe('Mark Tree (Bar Chimes) Preset', () => {
  it('registers mark_tree on shelf "Instruments" with sound enabled and a note card', () => {
    expect(PRESETS.mark_tree).toBeDefined();
    expect(PRESETS.mark_tree.sound).toBe(true);
    expect(PRESETS.mark_tree.scene.nodes.length).toBe(24); // stand + striker + 22 chimes
    expect(PRESET_SHELF.mark_tree).toBe('Instruments');

    const card = makePresetNoteCard('mark_tree');
    expect(card).not.toBeNull();
    expect(card!.markdown).toMatch(/^#\s+/);
    expect(card!.markdown).toContain('## Try it');
  });

  it('produces strictly monotonic high-Q metallic tube modes and audible brass-striker impacts across all 22 chimes', () => {
    const striker = markTreePreset.nodes.find((n) => n.id === 'mark_tree_striker')!;
    const chimes = markTreePreset.nodes.filter((n) => n.id.startsWith('mark_chime_'));
    expect(striker).toBeDefined();
    expect(chimes).toHaveLength(22);

    let prevHz = 0;
    for (let i = 0; i < chimes.length; i++) {
      const chime = chimes[i];
      const profile = estimateBodyModes(chime);
      expect(profile.regime).toBe('tube');
      expect(profile.modes.length).toBeGreaterThanOrEqual(i < 16 ? 3 : 2);
      expect(profile.fundamentalHz).toBeGreaterThan(prevHz);
      prevHz = profile.fundamentalHz;

      // High-Q metallic shimmer sustain
      expect(profile.modes[0].decaySec).toBeGreaterThan(0.35);

      // Verify brass-striker impact at ~14% from bottom free end yields strong fundamental + overtones
      const rodGeom = chime.geoms.find((g) => g.name.startsWith('chime_rod_'))!;
      const halfLen = rodGeom.size[1];
      const rodLocalCenterZ = rodGeom.pos?.[2] ?? 0;
      const hitLocalZ = rodLocalCenterZ - halfLen * 0.72; // ~14% from bottom free end
      const impact = resolveTwoBodyImpact(profile, chime, {
        impulseNs: 0.018,
        localPoint: [0, -0.0045, hitLocalZ],
        selfGeomName: rodGeom.name,
        strikerNode: striker,
        strikerGeomName: 'striker_brass_tip',
      });
      expect(impact.voices.length).toBeGreaterThanOrEqual(i < 14 ? 2 : 1);
      expect(impact.voices[0].gain).toBeGreaterThan(0.05);
    }

    const lowHz = estimateBodyModes(chimes[0]).fundamentalHz;
    const highHz = estimateBodyModes(chimes[chimes.length - 1]).fundamentalHz;
    expect(lowHz).toBeGreaterThan(700);
    expect(lowHz).toBeLessThan(1000);
    expect(highHz).toBeGreaterThan(3800);
    expect(highHz).toBeLessThan(5600);
  });

  it('compiles with 0 t=0 contacts and physically strikes all 22 chimes in ascending and descending starfall sweeps', async () => {
    const sim = await simulate(markTreePreset);
    try {
      // Zero interpenetrations at t = 0
      expect(sim.data.ncon).toBe(0);

      const strikerBid = sim.bodyId('Brass Sweeper Striker');
      expect(strikerBid).toBeGreaterThan(0);

      const chimeBids: number[] = [];
      for (let idx = 1; idx <= 22; idx++) {
        const node = markTreePreset.nodes.find((n) => n.id === `mark_chime_${idx}`)!;
        const bid = sim.bodyId(node.name);
        expect(bid).toBeGreaterThan(0);
        chimeBids.push(bid);
      }

      const firstAscHitTime = new Array<number>(22).fill(-1);
      const peakSwingY = new Array<number>(22).fill(0);
      const dt = sim.model.opt.timestep;

      // 1. Run ascending sweep (0 .. 1.55 s)
      const ascSteps = Math.round(1.55 / dt);
      for (let s = 0; s < ascSteps; s++) {
        sim.step(1);
        const now = sim.time();

        const ncon = sim.data.ncon;
        if (ncon > 0) {
          const contactVec = sim.data.contact;
          try {
            for (let c = 0; c < ncon; c++) {
              const ct = contactVec.get(c);
              if (!ct) continue;
              try {
                const b1 = sim.model.geom_bodyid[ct.geom1];
                const b2 = sim.model.geom_bodyid[ct.geom2];
                const other = b1 === strikerBid ? b2 : b2 === strikerBid ? b1 : -1;
                if (other >= 0) {
                  const idx = chimeBids.indexOf(other);
                  if (idx >= 0 && firstAscHitTime[idx] < 0) {
                    firstAscHitTime[idx] = now;
                  }
                }
              } finally {
                ct.delete?.();
              }
            }
          } finally {
            contactVec.delete?.();
          }
        }

        for (let i = 0; i < 22; i++) {
          const swing = Math.abs(sim.jointPos(`chime_${i + 1}_swing_y`));
          if (swing > peakSwingY[i]) peakSwingY[i] = swing;
        }
      }

      // Every single one of the 22 chimes must be physically struck during the ascending sweep!
      const qAfterAsc = sim.jointPos('mark_tree_sweep');
      for (let i = 0; i < 22; i++) {
        expect(firstAscHitTime[i], `chime ${i + 1} was not struck on ascending sweep (qAfterAsc=${qAfterAsc.toFixed(4)}, hits=${firstAscHitTime.filter(t => t > 0).length})`).toBeGreaterThan(0.15);
        expect(peakSwingY[i], `chime ${i + 1} did not swing after strike`).toBeGreaterThan(0.05);
      }

      // Contact timestamps must progress monotonically from chime 1 to chime 22
      for (let i = 1; i < 22; i++) {
        expect(firstAscHitTime[i]).toBeGreaterThanOrEqual(firstAscHitTime[i - 1] - 0.01);
      }
      expect(firstAscHitTime[21]).toBeGreaterThan(firstAscHitTime[0] + 0.5);

      // 2. Continue through shimmer pause and descending sweep (1.55 .. 4.95 s)
      const firstDescHitTime = new Array<number>(22).fill(-1);
      const restSteps = Math.round((4.95 - 1.55) / dt);
      for (let s = 0; s < restSteps; s++) {
        sim.step(1);
        const now = sim.time();
        if (now < 3.45) continue;

        const ncon = sim.data.ncon;
        if (ncon > 0) {
          const contactVec = sim.data.contact;
          try {
            for (let c = 0; c < ncon; c++) {
              const ct = contactVec.get(c);
              if (!ct) continue;
              try {
                const b1 = sim.model.geom_bodyid[ct.geom1];
                const b2 = sim.model.geom_bodyid[ct.geom2];
                const other = b1 === strikerBid ? b2 : b2 === strikerBid ? b1 : -1;
                if (other >= 0) {
                  const idx = chimeBids.indexOf(other);
                  if (idx >= 0 && firstDescHitTime[idx] < 0) {
                    firstDescHitTime[idx] = now;
                  }
                }
              } finally {
                ct.delete?.();
              }
            }
          } finally {
            contactVec.delete?.();
          }
        }
      }

      // Descending sweep hits from high (22) back down to low (1)
      const descHitCount = firstDescHitTime.filter((t) => t > 3.45).length;
      expect(descHitCount).toBeGreaterThanOrEqual(20);
      expect(firstDescHitTime[0]).toBeGreaterThan(firstDescHitTime[21] + 0.5);

      // Final striker position is finite and back near left park
      const qEnd = sim.jointPos('mark_tree_sweep');
      expect(Number.isFinite(qEnd)).toBe(true);
      expect(Math.abs(qEnd)).toBeLessThan(0.03);
    } finally {
      sim.dispose();
    }
  });
});

import { describe, expect, it } from 'vitest';
import { bongoDrumsPreset } from '../src/presets/bongoDrums';
import { PRESETS } from '../src/presets/presetScenes';
import { PRESET_SHELF } from '../src/utils/sceneCatalog';
import { evaluateTensionedMembrane } from '../src/utils/membraneAcoustics';
import {
  buildCoupledDrumConfig,
  createCoupledDrumState,
  stepCoupledDrumFdtd,
  triggerCoupledDrumStrike,
} from '../src/utils/acoustics/coupledDrumFdtd';
import { inferMalletMaterialClass, isHandStrikerNode } from '../src/utils/acoustics/malletContact';
import { estimateBodyModes, resolveTwoBodyImpact } from '../src/utils/modalAudio';
import { analyze3DCavityAndPorts } from '../src/utils/solidAcoustics3D';
import type { SceneNode } from '../src/types/scene';

function findNode(nodes: SceneNode[], id: string): SceneNode {
  const found = nodes.find((n) => n.id === id);
  if (!found) throw new Error(`Missing node "${id}" in bongoDrumsPreset`);
  return found;
}

function signedMeshVolume(verts: number[], faces: number[]): number {
  let vol6 = 0;
  for (let i = 0; i + 2 < faces.length; i += 3) {
    const a = faces[i] * 3;
    const b = faces[i + 1] * 3;
    const c = faces[i + 2] * 3;
    const ax = verts[a], ay = verts[a + 1], az = verts[a + 2];
    const bx = verts[b], by = verts[b + 1], bz = verts[b + 2];
    const cx = verts[c], cy = verts[c + 1], cz = verts[c + 2];
    vol6 +=
      ax * (by * cz - bz * cy) +
      ay * (bz * cx - bx * cz) +
      az * (bx * cy - by * cx);
  }
  return vol6 / 6;
}

describe('Bongo Drums — Open-Bottom Conical Shell & Hand-Drum Acoustics', () => {
  const nodes = bongoDrumsPreset.nodes;
  const machoShell = findNode(nodes, 'macho_shell');
  const hembraShell = findNode(nodes, 'hembra_shell');
  const machoHead = findNode(nodes, 'macho_head');
  const hembraHead = findNode(nodes, 'hembra_head');
  const machoOpenHand = findNode(nodes, 'macho_open_hand');
  const machoSlapFinger = findNode(nodes, 'macho_slap_finger');
  const hembraOpenHand = findNode(nodes, 'hembra_open_hand');

  it('registers bongo_drums in PRESETS and PRESET_SHELF with outward-wound hollow CSG conical shells', () => {
    expect(PRESETS.bongo_drums).toBeDefined();
    expect(PRESETS.bongo_drums.sound).toBe(true);
    expect(PRESET_SHELF.bongo_drums).toBe('Instruments');

    for (const shell of [machoShell, hembraShell]) {
      expect(shell.csgEnabled).toBe(true);
      const meshGeoms = (shell.geoms ?? []).filter((g) => g.type === 'mesh');
      expect(meshGeoms.length).toBeGreaterThanOrEqual(2);
      for (const mg of meshGeoms) {
        expect(mg.dynamic).toBe(true);
        expect(mg.renderVertices?.length).toBeGreaterThan(0);
        expect(mg.vertices?.length).toBe(mg.renderVertices?.length);
        expect(signedMeshVolume(mg.renderVertices!, mg.faces!)).toBeGreaterThan(0);
      }

      const cav = analyze3DCavityAndPorts(shell);
      expect(cav.hasHollowCavity).toBe(true);
      expect(cav.cavityVolumeM3).toBeGreaterThan(0.0012);
      expect(cav.isOpenCupOrShell || cav.ports.length >= 2).toBe(true);
    }
  });

  it('tunes Macho distinctly higher than Hembra in a classic fourth-to-fifth bongo interval', () => {
    const machoEval = evaluateTensionedMembrane(machoHead, nodes)!;
    const hembraEval = evaluateTensionedMembrane(hembraHead, nodes)!;

    expect(machoEval).not.toBeNull();
    expect(hembraEval).not.toBeNull();

    // Macho ~330–400 Hz, Hembra ~230–280 Hz
    expect(machoEval.fundamentalHz).toBeGreaterThan(330);
    expect(machoEval.fundamentalHz).toBeLessThan(410);
    expect(hembraEval.fundamentalHz).toBeGreaterThan(220);
    expect(hembraEval.fundamentalHz).toBeLessThan(285);

    const intervalRatio = machoEval.fundamentalHz / hembraEval.fundamentalHz;
    expect(intervalRatio).toBeGreaterThan(1.30);
    expect(intervalRatio).toBeLessThan(1.58);
  });

  it('detects open-bottom conical shells with woody quarter-wave resonance and no closed-kettle timpani over-shift', () => {
    const machoEval = evaluateTensionedMembrane(machoHead, nodes)!;
    const hembraEval = evaluateTensionedMembrane(hembraHead, nodes)!;

    for (const ev of [machoEval, hembraEval]) {
      expect(ev.hasShellCavity).toBe(true);
      expect(ev.isClosedKettle).toBe(false);
      expect(ev.isOpenBottomShell).toBe(true);
      // Conical taper ratio (rBot / rTop ≈ 0.78..0.82)
      expect(ev.shellTaperRatio).toBeGreaterThan(0.65);
      expect(ev.shellTaperRatio).toBeLessThan(0.95);
      // Open-bottom woody quarter-wave/Helmholtz air resonance in low-mid pop band
      expect(ev.shellHelmholtzHz).not.toBeNull();
      expect(ev.shellHelmholtzHz!).toBeGreaterThan(220);
      expect(ev.shellHelmholtzHz!).toBeLessThan(460);
      // Circular Bessel (1,1)/(0,1) ratio remains near natural open-head ratio (~1.55–1.80), not timpani 1.50 harmonic lock
      expect(ev.modeRatios[0]).toBe(1);
      expect(ev.modeRatios[1]).toBeGreaterThan(1.52);
      expect(ev.modeRatios[1]).toBeLessThan(1.90);
    }
  });

  it('distinguishes fleshy hand strikers, dry center muffling, open tones, and bright high-velocity rim slaps', () => {
    expect(isHandStrikerNode(machoOpenHand, 'macho_finger_pad')).toBe(true);
    expect(isHandStrikerNode(machoSlapFinger, 'macho_slap_fingertip')).toBe(true);
    expect(isHandStrikerNode(hembraOpenHand, 'hembra_palm_pad')).toBe(true);
    expect(inferMalletMaterialClass(machoOpenHand, 'macho_finger_pad', 0.09e9)).toBe('hand_flesh');

    const centerMuffle = evaluateTensionedMembrane(machoHead, nodes, {
      impulseNs: 0.16,
      localPoint: [0.006, 0.004, 0], // r/R ≈ 0.09 -> dry center palm muffle
      strikerNode: machoOpenHand,
      strikerGeomName: 'macho_finger_pad',
    })!;
    const softOpen = evaluateTensionedMembrane(machoHead, nodes, {
      impulseNs: 0.16,
      localPoint: [0.038, 0.0, 0], // r/R ≈ 0.46 -> open tone
      strikerNode: machoOpenHand,
      strikerGeomName: 'macho_finger_pad',
    })!;
    const hardSlap = evaluateTensionedMembrane(machoHead, nodes, {
      impulseNs: 0.42,
      localPoint: [0.066, 0.0, 0], // r/R ≈ 0.80 -> sharp rim-edge slap
      strikerNode: machoSlapFinger,
      strikerGeomName: 'macho_slap_fingertip',
    })!;

    expect(centerMuffle.strikeArticulation).toBe('muffled');
    expect(softOpen.strikeArticulation).toBe('open');
    expect(hardSlap.strikeArticulation).toBe('slap');

    // Hard rim slap produces measurably stronger upward nonlinear pitch glide and brighter transient than soft open tone
    expect(hardSlap.pitchGlide.semitones).toBeGreaterThan(softOpen.pitchGlide.semitones * 1.5);
    expect(hardSlap.pitchGlide.semitones).toBeGreaterThan(1.0);
    expect(hardSlap.profile.contactDurationSec).toBeLessThan(softOpen.profile.contactDurationSec);
    expect(hardSlap.profile.material.brightness).toBeGreaterThan(softOpen.profile.material.brightness);

    // Dry center muffle damps sustain faster (shorter decay) and has longer fleshy contact than open tone
    expect(centerMuffle.profile.modes[0].decaySec).toBeLessThan(softOpen.profile.modes[0].decaySec);
    expect(centerMuffle.profile.contactDurationSec).toBeGreaterThan(softOpen.profile.contactDurationSec);
  });

  it('yields audible modal & open-bottom FDTD synthesis plus twin-drum bridge sympathetic coupling via resolveTwoBodyImpact', () => {
    const machoProfile = estimateBodyModes(machoHead, nodes);
    const hembraProfile = estimateBodyModes(hembraHead, nodes);

    const machoImpact = resolveTwoBodyImpact(machoProfile, machoHead, {
      impulseNs: 0.34,
      localPoint: [0.038, 0, 0],
      strikerNode: machoOpenHand,
      strikerGeomName: 'macho_finger_pad',
      sceneNodes: nodes,
    });
    const hembraImpact = resolveTwoBodyImpact(hembraProfile, hembraHead, {
      impulseNs: 0.40,
      localPoint: [0.050, 0, 0],
      strikerNode: hembraOpenHand,
      strikerGeomName: 'hembra_palm_pad',
      sceneNodes: nodes,
    });

    for (const imp of [machoImpact, hembraImpact]) {
      expect(imp.voices.length).toBeGreaterThanOrEqual(4);
      expect(imp.voices[0].gain).toBeGreaterThan(0.15);
      expect(imp.voices[0].decaySec).toBeGreaterThan(0.03);
      expect(imp.radiationScale).toBeGreaterThan(0.8);
      expect(imp.coupledDrum).toBeDefined();
      expect(imp.coupledDrum!.isOpenBottom).toBe(true);
      expect(imp.coupledDrum!.isClosedKettle).toBe(false);
      expect(imp.coupledDrum!.hasVent).toBe(true);
      expect(imp.coupledDrum!.kettleTaper).toBeGreaterThan(0.15);
    }

    // Twin-drum wooden-bridge sympathetic coupling: striking Macho excites Hembra and vice versa
    expect(machoImpact.sympatheticStrikes?.length).toBe(1);
    expect(machoImpact.sympatheticStrikes![0].nodeId).toBe('hembra_head');
    expect(machoImpact.sympatheticStrikes![0].coupledDrum.impulseNs).toBeLessThan(
      machoImpact.coupledDrum!.impulseNs * 0.25,
    );
    expect(machoImpact.sympatheticStrikes![0].coupledDrum.rimshotGain).toBe(0);

    expect(hembraImpact.sympatheticStrikes?.length).toBe(1);
    expect(hembraImpact.sympatheticStrikes![0].nodeId).toBe('macho_head');
    expect(hembraImpact.sympatheticStrikes![0].coupledDrum.impulseNs).toBeLessThan(
      hembraImpact.coupledDrum!.impulseNs * 0.25,
    );

    // Step the open-bottom conical FDTD on Macho slap & Hembra open tone to verify stable non-zero audio & vent radiation
    const slapCfg = buildCoupledDrumConfig(machoHead, machoProfile, 0.42, {
      sceneNodes: nodes,
      localPoint: [0.066, 0, 0],
      strikerNode: machoSlapFinger,
      strikerGeomName: 'macho_slap_fingertip',
      sampleRate: 48000,
    })!;
    expect(slapCfg.rimshotGain).toBeGreaterThan(0.35);

    const state = createCoupledDrumState(slapCfg);
    triggerCoupledDrumStrike(state);
    let peakOut = 0;
    let peakVent = 0;
    for (let s = 0; s < 4800; s++) {
      const sample = stepCoupledDrumFdtd(state);
      expect(Number.isFinite(sample)).toBe(true);
      if (Math.abs(sample) > peakOut) peakOut = Math.abs(sample);
      if (Math.abs(state.lastVentSample) > peakVent) peakVent = Math.abs(state.lastVentSample);
    }
    expect(peakOut).toBeGreaterThan(0.02);
    expect(peakOut).toBeLessThanOrEqual(1.0);
    expect(peakVent).toBeGreaterThan(1e-4);
  });
});

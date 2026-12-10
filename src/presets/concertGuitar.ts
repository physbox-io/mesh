import type { SceneGraph, SceneNode } from '../types/scene';
import { noteToHz } from '../utils/acousticTuning';
import { buildMountedStringsForBody } from '../utils/stringAcoustics';

/**
 * Acoustic Concert Guitar (2-Polarization Plucked Waveguide + WebGPU Stereo Body IR):
 *
 * Showcases:
 * - Item 3 (Two-Polarization Time-Domain Plucked String Waveguide): 6 phosphor-bronze
 *   strings tuned to standard guitar tuning (E2, A2, D3, G3, B3, E4) with realistic
 *   vertical/horizontal polarization coupling (two-stage decay), Kirchhoff–Carrier
 *   amplitude-dependent pitch droop, and low-action fretboard buzz on strong bass plucks.
 * - Item 1 (Live WebGPU Stereo IR Hot-Swap): hollow spruce/mahogany soundbox bakes
 *   an orthotropic stereo FDTD body IR in the background and hot-swaps live.
 */
export const concertGuitarPreset: SceneGraph = (() => {
  const soundbox: SceneNode = {
    id: 'guitar_soundbox',
    name: 'Spruce Guitar Soundbox',
    type: 'body',
    pos: [0, 0, 0.044],
    deformMaterial: 'softwood',
    csgEnabled: true,
    collision: 'hull',
    script: `// Expressive arpeggio strum sweeping back and forth across all 6 strings (E2..E4)
const t = api.getTime();
// Alternate between gentle fingerstyle sweep and stronger bass-to-treble strum
const cycle = Math.floor(t / 3.2);
const speed = (cycle % 2 === 0) ? 1.85 : 2.55;
const target = 0.088 + 0.088 * Math.sin(t * speed - Math.PI * 0.5);
const x = api.getJointPosition('guitar_pick_sweep');
api.applyJointForce('guitar_pick_sweep', 180 * (target - x));
`,
    joints: [],
    geoms: [
      {
        name: 'guitar_outer_body',
        type: 'box',
        size: [0.11, 0.21, 0.044],
        rgba: [0.80, 0.58, 0.34, 1],
      },
      {
        name: 'guitar_air_chamber',
        type: 'box',
        size: [0.104, 0.202, 0.040],
        pos: [0, 0, 0],
        csg: 'difference',
        rgba: [0.24, 0.15, 0.09, 0.35],
      },
      {
        name: 'guitar_soundhole',
        type: 'cylinder',
        size: [0.038, 0.012],
        pos: [0, -0.020, 0.042],
        csg: 'difference',
        rgba: [0.12, 0.08, 0.06, 0.6],
      },
    ],
    children: [],
  };

  // Standard 6-string guitar tuning: E2, A2, D3, G3, B3, E4
  const notesHz = ['E2', 'A2', 'D3', 'G3', 'B3', 'E4'].map((n) => noteToHz(n) ?? 110);
  const strings = buildMountedStringsForBody(soundbox, {
    notes: notesHz,
    material: 'bronze',
    pluckPos: 0.22,
  });

  // Configure realistic polarization angle (two-stage vertical/horizontal decay);
  // fretboard action height is measured directly from the 3D gap to `guitar_fretboard` below!
  for (let i = 0; i < strings.length; i++) {
    const s = strings[i];
    if (s.acousticString) {
      s.acousticString.polarizationAngleDeg = 38;
    }
  }

  // Rosewood fretboard beneath the strings (3D gap sets physical fret-buzz actionHeightMm automatically!)
  const guitarFretboard: SceneNode = {
    id: 'guitar_fretboard',
    name: 'Rosewood Fretboard',
    type: 'body',
    pos: [0, 0.072, 0],
    deformMaterial: 'hardwood',
    joints: [],
    geoms: [
      {
        name: 'guitar_fretboard_slab',
        type: 'box',
        size: [0.068, 0.098, 0.0028],
        pos: [0, 0, 0.0462],
        rgba: [0.22, 0.12, 0.08, 1],
        contype: 0,
        conaffinity: 0,
      },
    ],
    children: [],
  };

  // Rosewood bridge saddle & bone nut (visual, non-colliding so soundbox hull stays crisp)
  const guitarBridge: SceneNode = {
    id: 'guitar_bridge',
    name: 'Rosewood Bridge Saddle',
    type: 'body',
    pos: [0, -0.172, 0],
    deformMaterial: 'hardwood',
    joints: [],
    geoms: [
      {
        name: 'guitar_bridge_saddle',
        type: 'box',
        size: [0.074, 0.005, 0.0045],
        pos: [0, 0, 0.048],
        rgba: [0.25, 0.13, 0.08, 1],
        contype: 0,
        conaffinity: 0,
      },
    ],
    children: [],
  };

  const guitarNut: SceneNode = {
    id: 'guitar_nut',
    name: 'Bone Nut Saddle',
    type: 'body',
    pos: [0, 0.172, 0],
    deformMaterial: 'hardwood',
    joints: [],
    geoms: [
      {
        name: 'guitar_nut_saddle',
        type: 'box',
        size: [0.074, 0.004, 0.0045],
        pos: [0, 0, 0.048],
        rgba: [0.93, 0.91, 0.85, 1],
        contype: 0,
        conaffinity: 0,
      },
    ],
    children: [],
  };

  // Arpeggio plectrum starting clear of the bass E2 string (x = -0.088)
  const plectrum: SceneNode = {
    id: 'guitar_plectrum',
    name: 'Celluloid Guitar Pick',
    type: 'body',
    pos: [-0.088, -0.082, 0.05515],
    deformMaterial: 'plastic',
    joints: [
      {
        name: 'guitar_pick_sweep',
        type: 'slide',
        axis: [1, 0, 0],
        damping: 2.6,
        limited: true,
        range: [-0.02, 0.20],
      },
      {
        name: 'guitar_pick_flex',
        type: 'slide',
        axis: [0, 0, 1],
        stiffness: 620,
        damping: 2.4,
        limited: true,
        range: [-0.0005, 0.0045],
      },
    ],
    geoms: [
      {
        name: 'guitar_pick_tip',
        type: 'capsule',
        fromto: [0, 0, 0.016, 0, 0, 0],
        size: [0.0028],
        mass: 0.006,
        friction: [0.04, 0.001, 0.0001],
        solref: [0.005, 0.75],
        rgba: [0.85, 0.62, 0.24, 1],
      },
      {
        name: 'guitar_pick_arm',
        type: 'box',
        size: [0.006, 0.015, 0.003],
        pos: [0, 0, 0.020],
        mass: 0.012,
        rgba: [0.30, 0.20, 0.14, 1],
        contype: 0,
        conaffinity: 0,
      },
    ],
    children: [],
  };

  soundbox.children = [guitarBridge, guitarNut, guitarFretboard, ...strings, plectrum];
  return { nodes: [soundbox] };
})();

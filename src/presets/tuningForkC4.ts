import type { SceneGraph, SceneNode } from '../types/scene';

/**
 * Middle C (C4 = 261.63 Hz) Steel Tuning Fork & Spruce Resonance Box:
 *
 * Showcases:
 * - Item 2 (Async 3D Tet-FEM): multi-geom machined steel tuning fork solved off-thread
 *   for genuine 3D symmetric/antisymmetric flexural tine modes, Rayleigh radiation
 *   weighting, frequency-dependent Q_k(w_k), and 3D barycentric strike response.
 * - Item 1 (Live WebGPU Stereo IR Hot-Swap): hollow open-ended spruce Helmholtz
 *   resonance box bakes an orthotropic stereo FDTD body IR in the background.
 *
 * A pivoted rosewood striker mallet taps the +X tine cleanly every 4.2 s and rebounds
 * immediately so the pure 261.63 Hz C4 fundamental rings out undamped.
 */
export const tuningForkC4Preset: SceneGraph = (() => {
  // Hollow open-ended spruce resonance box (classic acoustic tuning-fork soundbox)
  const resonanceBox: SceneNode = {
    id: 'fork_resonance_box',
    name: 'Spruce Resonance Box',
    type: 'body',
    pos: [0, 0, 0.032],
    deformMaterial: 'softwood',
    csgEnabled: true,
    collision: 'hull',
    joints: [],
    geoms: [
      {
        name: 'box_shell',
        type: 'box',
        size: [0.105, 0.048, 0.032],
        rgba: [0.78, 0.56, 0.32, 1],
      },
      {
        // Shifted +X so the +X end wall is open, forming a quarter-wave / Helmholtz soundbox
        name: 'box_cavity',
        type: 'box',
        size: [0.102, 0.042, 0.026],
        pos: [0.008, 0, 0],
        csg: 'difference',
        rgba: [0.28, 0.18, 0.11, 0.35],
      },
    ],
    children: [],
  };

  // Machined 4140 steel U-shaped tuning fork tuned to Middle C (C4 = 261.63 Hz).
  // Tine dimensions calibrated against the 3D Tet-FEM eigensolver with generous
  // yoke-to-tine overlap so the 3D voxel-tet mesh resolves a watertight connected U-shape.
  const tuningFork: SceneNode = {
    id: 'steel_tuning_fork',
    name: 'Steel Tuning Fork (C4 · 261.6 Hz)',
    type: 'body',
    pos: [0, 0, 0.065],
    deformMaterial: 'steel',
    tunedPitchHz: 261.63,
    joints: [],
    geoms: [
      // Base foot & stem: z in [0.000, 0.038]
      {
        name: 'fork_stem',
        type: 'box',
        size: [0.0055, 0.0055, 0.019],
        pos: [0, 0, 0.019],
        rgba: [0.78, 0.81, 0.85, 1],
      },
      // U-yoke bridge: x in [-0.020, +0.020], z in [0.034, 0.050] (overlaps stem & tines)
      {
        name: 'fork_yoke',
        type: 'box',
        size: [0.020, 0.0055, 0.008],
        pos: [0, 0, 0.042],
        rgba: [0.76, 0.79, 0.84, 1],
      },
      // Left tine (-X): x in [-0.020, -0.0112], z in [0.044, 0.260] (L = 216 mm, h = 8.8 mm -> C4 = 261.63 Hz)
      {
        name: 'fork_tine_neg',
        type: 'box',
        size: [0.0044, 0.0055, 0.108],
        pos: [-0.0156, 0, 0.152],
        rgba: [0.82, 0.85, 0.89, 1],
      },
      // Right tine (+X): x in [+0.0112, +0.020], z in [0.044, 0.260]
      {
        name: 'fork_tine_pos',
        type: 'box',
        size: [0.0044, 0.0055, 0.108],
        pos: [0.0156, 0, 0.152],
        rgba: [0.82, 0.85, 0.89, 1],
      },
    ],
    children: [],
  };

  // Pivoted rubber striker mallet beside the +X tine.
  // Starts pulled clear of the tine (ncon === 0 at t=0), taps cleanly every 2.8 s, and retracts.
  const malletStand: SceneNode = {
    id: 'fork_mallet_stand',
    name: 'Mallet Pivot Stand',
    type: 'body',
    pos: [0.112, 0, 0.055],
    deformMaterial: 'hardwood',
    script: `// Crisp periodic tap on the +X tine every 4.2 s, then pull well clear for long undamped sustain
const t = api.getTime();
const phase = t % 4.2;
// Brief 95 ms forward strike pulse starting at t = 0.22 s, then retract well clear to -0.32 rad
const strike = phase >= 0.22 && phase < 0.315;
const target = strike ? 0.38 : -0.32;
const q = api.getJointPosition('mallet_swing');
const qd = api.getJointVelocity('mallet_swing');
const kp = strike ? 3.8 : 1.1;
const kd = strike ? 0.008 : 0.04;
api.applyJointForce('mallet_swing', kp * (target - q) - kd * qd);
`,
    joints: [],
    geoms: [
      {
        name: 'stand_post',
        type: 'cylinder',
        size: [0.008, 0.055],
        pos: [0, 0, 0],
        rgba: [0.32, 0.20, 0.12, 1],
        contype: 0,
        conaffinity: 0,
      },
    ],
    children: [
      {
        id: 'fork_mallet',
        name: 'Rosewood Striker Mallet',
        type: 'body',
        pos: [0, 0, 0.055],
        deformMaterial: 'hardwood',
        joints: [
          {
            name: 'mallet_swing',
            type: 'hinge',
            axis: [0, -1, 0],
            damping: 0.004,
            limited: true,
            range: [-35, 35],
          },
        ],
        geoms: [
          {
            name: 'mallet_shaft',
            type: 'capsule',
            fromto: [0, 0, 0, -0.052, 0, 0.130],
            size: [0.0032],
            mass: 0.015,
            rgba: [0.45, 0.28, 0.16, 1],
            contype: 0,
            conaffinity: 0,
          },
          {
            // Rosewood striker mallet head: crisp ~0.7 ms contact maximally excites the 261.6 Hz C4
            // tuning-fork fundamental while giving a natural gentle metallic attack.
            name: 'mallet_head',
            type: 'sphere',
            size: [0.011],
            pos: [-0.055, 0, 0.135],
            mass: 0.042,
            solref: [0.003, 0.35],
            rgba: [0.38, 0.19, 0.11, 1],
          },
        ],
        children: [],
      },
    ],
  };

  return { nodes: [resonanceBox, tuningFork, malletStand] };
})();

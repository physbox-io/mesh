import type { SceneGraph, SceneNode } from '../types/scene';

/**
 * Sweet-Potato Ceramic Ocarina (3D Reflection-Function Wind Exciter):
 *
 * Showcases:
 * - Item 4 (Reflection-Function Wind Exciter for Non-Tubular 3D Bores):
 *   A globular glazed ceramic Helmholtz cavity detected by `extractBoreWaveguide`
 *   as `boreMode: 'reflection'`, `nonTubularKind: 'globular_cavity'`.
 * - Four articulated fingerhole pads open and close sequentially through a lyrical
 *   melody phrase, updating the causal passive 512-tap reflection IR r[n] live with
 *   glitch-free crossfading inside `windBoreProcessor.js`.
 */
export const ceramicOcarinaPreset: SceneGraph = (() => {
  const holeSpecs = [
    { id: 'oca_pad_1', joint: 'oca_hole_1', x: -0.024, y: 0.006, z: 0.030, diaMm: 7.0, frac: 0.35 },
    { id: 'oca_pad_2', joint: 'oca_hole_2', x: -0.008, y: -0.005, z: 0.032, diaMm: 7.5, frac: 0.48 },
    { id: 'oca_pad_3', joint: 'oca_hole_3', x: 0.008, y: 0.005, z: 0.032, diaMm: 8.0, frac: 0.62 },
    { id: 'oca_pad_4', joint: 'oca_hole_4', x: 0.024, y: -0.005, z: 0.030, diaMm: 8.5, frac: 0.76 },
  ];

  const fingerPads: SceneNode[] = holeSpecs.map((h, idx) => ({
    id: h.id,
    name: `Finger Pad ${idx + 1}`,
    type: 'body',
    pos: [h.x, h.y, h.z],
    deformMaterial: 'wood',
    joints: [
      {
        name: h.joint,
        type: 'slide',
        axis: [0, 0, 1],
        damping: 0.9,
        limited: true,
        range: [0, 0.008],
      },
    ],
    geoms: [
      {
        name: `${h.id}_cap`,
        type: 'cylinder',
        size: [h.diaMm * 0.00058, 0.0022],
        mass: 0.004,
        rgba: [0.88, 0.78, 0.64, 1],
        contype: 0,
        conaffinity: 0,
      },
    ],
    children: [],
  }));

  // Visual mouthpiece spout welded to the ocarina side (non-colliding so ellipsoid cavity stays clean)
  const mouthpiece: SceneNode = {
    id: 'ocarina_mouthpiece',
    name: 'Ocarina Mouthpiece',
    type: 'body',
    pos: [-0.015, -0.042, 0.002],
    deformMaterial: 'ceramic',
    joints: [],
    geoms: [
      {
        name: 'mouthpiece_spout',
        type: 'box',
        size: [0.009, 0.016, 0.007],
        rgba: [0.15, 0.32, 0.52, 1],
        contype: 0,
        conaffinity: 0,
      },
    ],
    children: [],
  };

  const ocarina: SceneNode = {
    id: 'ceramic_ocarina',
    name: 'Cobalt Ceramic Ocarina',
    type: 'body',
    pos: [0, 0, 0.056],
    deformMaterial: 'ceramic',
    script: `// Play a lyrical 8-step melody by lifting/closing the 4 ocarina fingerhole pads
const t = api.getTime();
const step = Math.floor(t / 0.55) % 8;
// 0 = closed, 1 = open -> rising/falling Helmholtz cavity melody
const pattern = [
  [0, 0, 0, 0], // low root (all closed)
  [0, 0, 0, 1], // step up
  [0, 0, 1, 1], // third
  [0, 1, 1, 1], // fifth
  [1, 1, 1, 1], // high note (all open)
  [0, 1, 1, 1], // descend
  [0, 0, 1, 1],
  [0, 0, 0, 0], // resolve to root
][step];
const joints = ['oca_hole_1', 'oca_hole_2', 'oca_hole_3', 'oca_hole_4'];
for (let i = 0; i < 4; i++) {
  const target = pattern[i] ? 0.0075 : 0.0002;
  const q = api.getJointPosition(joints[i]);
  const qd = api.getJointVelocity(joints[i]);
  api.applyJointForce(joints[i], 32 * (target - q) - 1.4 * qd);
}
`,
    joints: [],
    geoms: [
      {
        name: 'ocarina_chamber',
        type: 'ellipsoid',
        size: [0.050, 0.033, 0.029],
        pos: [0, 0, 0],
        rgba: [0.18, 0.38, 0.60, 1],
      },
    ],
    windInstrument: {
      exciter: 'flute_jet',
      breathKPa: 1.9,
      embouchureHz: 523.25,
      toneholeJoints: holeSpecs.map((h) => ({
        jointName: h.joint,
        axialFraction: h.frac,
        diameterMm: h.diaMm,
      })),
    },
    children: [mouthpiece, ...fingerPads],
  };

  // Simple walnut display cradle resting on the floor beneath the ocarina (zero contact with ocarina)
  const stand: SceneNode = {
    id: 'ocarina_stand',
    name: 'Walnut Display Cradle',
    type: 'body',
    pos: [0, 0, 0.012],
    deformMaterial: 'hardwood',
    joints: [],
    geoms: [
      {
        name: 'cradle_base',
        type: 'box',
        size: [0.044, 0.024, 0.012],
        rgba: [0.34, 0.21, 0.12, 1],
        contype: 0,
        conaffinity: 0,
      },
    ],
    children: [],
  };

  return { nodes: [stand, ocarina] };
})();

import type { SceneGraph, SceneNode } from '../types/scene';

/**
 * Sweet-Potato Ceramic Ocarina (3D Reflection-Function Wind Exciter):
 *
 * Showcases:
 * - Item 4 (Reflection-Function Wind Exciter for Non-Tubular 3D Bores):
 *   A genuinely hollowed CSG ceramic Helmholtz chamber with carved windway,
 *   labium sound window, and 4 real cylindrical fingerholes punched through
 *   the glazed shell, detected by `extractBoreWaveguide` as `boreMode: 'reflection'`,
 *   `nonTubularKind: 'globular_cavity'`.
 * - Four articulated finger pads seal and uncover the real CSG fingerholes
 *   through a lyrical melody phrase, smoothly crossfading the 512-tap causal
 *   passive reflection IR r[n] inside `windBoreProcessor.js`.
 */
export const ceramicOcarinaPreset: SceneGraph = (() => {
  const rx = 0.044;
  const ry = 0.028;
  const rz = 0.024;
  const padHalfH = 0.0020;

  // Compute exact outer ellipsoid surface z at each fingerhole (x, y)
  const surfZ = (x: number, y: number): number => {
    const u = (x * x) / (rx * rx) + (y * y) / (ry * ry);
    return rz * Math.sqrt(Math.max(0.08, 1 - u));
  };

  // Musical soprano sweet-potato ocarina: graduated fingerholes so opening 0..4 holes
  // steps smoothly through a bright musical scale (C5..G5) on the true Helmholtz mode.
  const holeSpecs = [
    { id: 'oca_pad_1', joint: 'oca_hole_1', x: -0.020, y: 0.005, diaMm: 4.2, frac: (-0.020 + rx) / (2 * rx) },
    { id: 'oca_pad_2', joint: 'oca_hole_2', x: -0.007, y: -0.004, diaMm: 4.6, frac: (-0.007 + rx) / (2 * rx) },
    { id: 'oca_pad_3', joint: 'oca_hole_3', x: 0.007, y: 0.004, diaMm: 5.0, frac: (0.007 + rx) / (2 * rx) },
    { id: 'oca_pad_4', joint: 'oca_hole_4', x: 0.020, y: -0.004, diaMm: 5.6, frac: (0.020 + rx) / (2 * rx) },
  ];

  // Articulated cork/wood finger pads sitting flush over each real CSG hole when closed,
  // lifting 9 mm vertically when open to reveal the hollow ceramic chamber beneath.
  const fingerPads: SceneNode[] = holeSpecs.map((h, idx) => {
    const zTop = surfZ(h.x, h.y);
    return {
      id: h.id,
      name: `Finger Pad ${idx + 1}`,
      type: 'body',
      pos: [h.x, h.y, zTop + padHalfH - 0.0005],
      deformMaterial: 'softwood',
      joints: [
        {
          name: h.joint,
          type: 'slide',
          axis: [0, 0, 1],
          damping: 0.9,
          limited: true,
          range: [0, 0.011],
        },
      ],
      geoms: [
        {
          name: `${h.id}_cap`,
          type: 'cylinder',
          size: [h.diaMm * 0.00062, padHalfH],
          mass: 0.004,
          rgba: [0.88, 0.78, 0.64, 1],
          contype: 0,
          conaffinity: 0,
        },
      ],
      children: [],
    };
  });

  // Real CSG fingerhole cylinders punched cleanly through the top shell wall into the hollow cavity
  const csgFingerHoles = holeSpecs.map((h, idx) => {
    const zTop = surfZ(h.x, h.y);
    return {
      name: `fingerhole_${idx + 1}`,
      type: 'cylinder' as const,
      size: [h.diaMm * 0.0005, 0.010],
      pos: [h.x, h.y, zTop - 0.004] as [number, number, number],
      csg: 'difference' as const,
      rgba: [0.06, 0.09, 0.14, 1] as [number, number, number, number],
    };
  });

  const ocarina: SceneNode = {
    id: 'ceramic_ocarina',
    name: 'Cobalt Ceramic Ocarina',
    type: 'body',
    pos: [0, 0, 0.056],
    deformMaterial: 'ceramic',
    csgEnabled: true,
    collision: 'hull',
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
  const target = pattern[i] ? 0.0095 : 0.0002;
  const q = api.getJointPosition(joints[i]);
  const qd = api.getJointVelocity(joints[i]);
  api.applyJointForce(joints[i], 36 * (target - q) - 1.4 * qd);
}
`,
    joints: [],
    geoms: [
      // Outer glazed ceramic sweet-potato body
      {
        name: 'ocarina_outer_shell',
        type: 'ellipsoid',
        size: [rx, ry, rz],
        pos: [0, 0, 0],
        rgba: [0.16, 0.36, 0.58, 1],
      },
      // Integrated mouthpiece spout (unioned into the ceramic shell)
      {
        name: 'mouthpiece_spout',
        type: 'box',
        size: [0.0085, 0.015, 0.0068],
        pos: [-0.012, -0.030, 0.001],
        csg: 'union',
        rgba: [0.14, 0.33, 0.54, 1],
      },
      // Hollow interior Helmholtz air cavity (~68 cm^3 soprano ocarina)
      {
        name: 'ocarina_air_cavity',
        type: 'ellipsoid',
        size: [rx - 0.005, ry - 0.005, rz - 0.005],
        pos: [0, 0, 0],
        csg: 'difference',
        rgba: [0.06, 0.10, 0.16, 1],
      },
      // Windway air channel through the mouthpiece into the cavity
      {
        name: 'mouthpiece_windway',
        type: 'box',
        size: [0.0042, 0.020, 0.0020],
        pos: [-0.012, -0.031, 0.001],
        csg: 'difference',
        rgba: [0.05, 0.08, 0.12, 1],
      },
      // Labium / voicing sound window carved into the top of the chamber near the windway exit
      {
        name: 'labium_window',
        type: 'box',
        size: [0.0050, 0.0042, 0.011],
        pos: [-0.012, -0.017, 0.016],
        csg: 'difference',
        rgba: [0.05, 0.08, 0.12, 1],
      },
      // 4 real cylindrical fingerholes punched cleanly through the top wall
      ...csgFingerHoles,
    ],
    windInstrument: {
      exciter: 'flute_jet',
      breathKPa: 1.9,
      mouthRadiusM: 0.0072,
      embouchureHz: 587.33,
      toneholeJoints: holeSpecs.map((h) => ({
        jointName: h.joint,
        axialFraction: h.frac,
        diameterMm: h.diaMm,
      })),
    },
    children: [...fingerPads],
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

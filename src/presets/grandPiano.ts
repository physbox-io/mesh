import type { SceneGeom, SceneGraph, SceneNode } from '../types/scene';
import { noteToHz } from '../utils/acousticTuning';
import { tuneStringToPitch } from '../utils/stringAcoustics';

/**
 * Concert Grand Piano Acoustic Showcase (`grand_piano`):
 *
 * Physical & acoustic architecture:
 * - **Hollow Sitka Spruce Soundboard & Resonance Chamber** (`grand_piano_soundbox`,
 *   `csgEnabled: true`, `deformMaterial: 'softwood'`): 4 mm spruce top plate over a
 *   ~6.3 L hollow air cavity with a Ø72 mm cast-iron harp belly port (`f_H ≈ 171 Hz`),
 *   feeding the WebGPU orthotropic stereo FDTD body IR.
 * - **Curved Maple Bridge & Brass Capo d'Astro / Agraffe Bar**: Welded structural child
 *   bodies bearing directly on the spruce soundboard under all 8 strings (`bridgeCoupling = 1.0`),
 *   tracing the classic grand-piano wing curve from long bass to short treble.
 * - **8 Graded-Length Tensioned Music-Wire Steel Strings** (`C3, G3, C4, E4, G4, B4, D5, G5`,
 *   440 mm bass down to 216 mm treble): Tuned via Mersenne + Fletcher stiff-string law with
 *   vertical (`Z`) transverse pluck/strike slide joints and sympathetic cross-string coupling.
 * - **8 Hinged Felt-Tipped Piano Hammers**: Graduated maple shanks with compliant ivory wool-felt
 *   heads (`deformMaterial: 'rubber'`, `felt_hammer_head_*`), aligned to strike each string at
 *   exact `1/7.5` (`13.33%`) of its speaking length to suppress the harsh 7th harmonic, driven
 *   by a piano-style let-off escapement script performing a Cmaj9 grand arpeggio and rolled chord.
 * - **Concert Ebony Case, Gold Cast-Iron Harp, Open Propped Lid, Keyboard & Pedal Lyre**:
 *   Full curved grand wing silhouette, 3 tapered legs with brass casters, 3-pedal lyre,
 *   88-style ivory/ebony keybed, and open lid on a brass prop stick.
 */
export const grandPianoPreset: SceneGraph = (() => {
  const SOUNDBOX_Z = 0.240; // World Z center of the spruce soundbox
  const SOUNDBOX_HALF_Z = 0.024; // Top spruce soundboard at local z = +0.024 (world z = 0.264 m)
  const STRING_LOCAL_Z = 0.032; // Strings sit 8 mm above spruce soundboard (world z = 0.272 m)
  const STRING_WORLD_Z = +(SOUNDBOX_Z + STRING_LOCAL_Z).toFixed(4); // 0.272 m

  const Y_FRONT = -0.180; // Capo d'astro / agraffe front termination line
  const STRIKE_FRACTION = 1 / 7.5; // ~13.33% (between 1/8 and 1/7 to suppress the harsh 7th harmonic)

  const stringSpecs = [
    { note: 'C3', x: -0.140, lengthM: 0.440, initDiamMm: 0.90 },
    { note: 'G3', x: -0.100, lengthM: 0.420, initDiamMm: 0.80 },
    { note: 'C4', x: -0.060, lengthM: 0.390, initDiamMm: 0.72 },
    { note: 'E4', x: -0.020, lengthM: 0.352, initDiamMm: 0.66 },
    { note: 'G4', x: 0.020, lengthM: 0.312, initDiamMm: 0.62 },
    { note: 'B4', x: 0.060, lengthM: 0.276, initDiamMm: 0.56 },
    { note: 'D5', x: 0.100, lengthM: 0.244, initDiamMm: 0.52 },
    { note: 'G5', x: 0.140, lengthM: 0.216, initDiamMm: 0.46 },
  ] as const;

  const HAMMER_PIVOT_Y = -0.220;
  const HAMMER_PIVOT_Z = 0.296; // 24 mm above string center (0.272 m)
  const HAMMER_HEAD_R = 0.0085; // 17 mm dia wool felt hammer crown
  const HAMMER_HEAD_LOCAL_Z = -0.003; // Rest head bottom at z = 0.2845 m (11.5 mm clear above string top!)
  const REST_CLEARANCE_M = HAMMER_PIVOT_Z + HAMMER_HEAD_LOCAL_Z - HAMMER_HEAD_R - (STRING_WORLD_Z + 0.0012);

  // Per-hammer reach, touch angle, let-off angle, and mechanical stop angle
  const hammerKinematics = stringSpecs.map((s) => {
    const yStrike = +(Y_FRONT + s.lengthM * STRIKE_FRACTION).toFixed(5);
    const reachM = +(yStrike - HAMMER_PIVOT_Y).toFixed(5);
    const touchRad = -Math.asin(Math.min(0.95, REST_CLEARANCE_M / reachM));
    // Cut drive torque ~1.8 mm before string contact so impact & rebound are 100% ballistic!
    const letOffRad = +(touchRad + 0.018).toFixed(4);
    // Hard stop allows ~3.2 mm string deflection while staying well above the spruce soundboard
    const minDeg = +((-Math.asin(Math.min(0.95, (REST_CLEARANCE_M + 0.0032) / reachM)) * 180) / Math.PI).toFixed(2);
    return { yStrike, reachM, touchRad, letOffRad, minDeg };
  });

  // Automated Cmaj9 grand piano arpeggio + expressive rolled chord with piano-style let-off escapement
  const letOffList = hammerKinematics.map((h) => h.letOffRad).join(', ');
  const controllerScript = `// Concert Grand Piano Automaton — Cmaj9 Grand Arpeggio & Rolled Chord with Let-Off Escapement
// Notes: 0=C3, 1=G3, 2=C4, 3=E4, 4=G4, 5=B4, 6=D5, 7=G5
const score = [
  // Rising Cmaj9 arpeggio (mezzo-forte)
  [0, 0.08, 0.34],
  [1, 0.34, 0.32],
  [2, 0.60, 0.30],
  [3, 0.86, 0.28],
  [4, 1.12, 0.27],
  [5, 1.38, 0.26],
  [6, 1.64, 0.25],
  [7, 1.90, 0.25],
  // Descending crystalline filigree
  [6, 2.26, 0.22],
  [5, 2.50, 0.22],
  [4, 2.74, 0.23],
  [3, 2.98, 0.24],
  [2, 3.22, 0.26],
  [1, 3.46, 0.28],
  // Expressive rolled Cmaj9 chord finale (bass-to-treble sweep)
  [0, 3.85, 0.38],
  [2, 3.91, 0.34],
  [4, 3.97, 0.31],
  [5, 4.03, 0.29],
  [6, 4.09, 0.28],
  [7, 4.15, 0.28],
];
const letOff = [${letOffList}];
const period = 5.20;
const tLoop = api.getTime() % period;

for (let i = 0; i < score.length; i++) {
  const idx = score[i][0];
  const t0 = score[i][1];
  const torque = score[i][2];
  const dt = tLoop - t0;
  if (dt >= 0 && dt < 0.036) {
    const jName = 'piano_hammer_hinge_' + idx;
    const q = api.getJointPosition(jName);
    // Let-off escapement: release drive just above string contact for crisp ballistic rebound
    if (q > letOff[idx]) {
      api.applyJointForce(jName, -torque);
    }
  }
}
`;

  // 1. Hollow Sitka Spruce Soundboard & Resonance Chamber (`grand_piano_soundbox`)
  const soundbox: SceneNode = {
    id: 'grand_piano_soundbox',
    name: 'Spruce Grand Piano Soundbox',
    type: 'body',
    pos: [0, 0, SOUNDBOX_Z],
    deformMaterial: 'softwood',
    csgEnabled: true,
    collision: 'hull',
    script: controllerScript,
    joints: [],
    geoms: [
      {
        name: 'spruce_soundboard_body',
        type: 'box',
        size: [0.182, 0.240, SOUNDBOX_HALF_Z], // X: [-0.182, 0.182], Y: [-0.200, 0.280], Z: [-0.024, +0.024]
        pos: [0, 0.040, 0],
        rgba: [0.86, 0.68, 0.42, 1],
      },
      {
        name: 'spruce_resonance_cavity',
        type: 'box',
        size: [0.172, 0.230, 0.020], // Leaves 4.0 mm Sitka spruce top soundboard & 4.0 mm back plate
        pos: [0, 0.040, 0],
        csg: 'difference',
        rgba: [0.30, 0.20, 0.12, 0.35],
      },
      {
        // Acoustic belly port on the open treble wing (clear of the shorter treble strings)
        name: 'soundboard_belly_port',
        type: 'cylinder',
        size: [0.036, 0.010],
        pos: [0.095, 0.180, 0.022],
        csg: 'difference',
        rgba: [0.14, 0.09, 0.06, 0.6],
      },
    ],
    children: [],
  };

  // 2. Curved Maple Bridge (welded static child bearing directly on spruce soundboard under all 8 strings)
  const bridgeGeoms: SceneGeom[] = [];
  for (let i = 0; i < stringSpecs.length; i++) {
    const s = stringSpecs[i];
    const yBack = +(Y_FRONT + s.lengthM).toFixed(5);
    // Bridge saddle bearing pad right under string i's rear termination (z = 0.024..0.032)
    bridgeGeoms.push({
      name: `bridge_saddle_${i}`,
      type: 'box',
      size: [0.014, 0.008, 0.004],
      pos: [s.x, yBack, 0.028],
      rgba: [0.58, 0.36, 0.18, 1],
      contype: 0,
      conaffinity: 0,
    });
    // Continuous curved maple bridge beam linking adjacent bridge saddles
    if (i < stringSpecs.length - 1) {
      const next = stringSpecs[i + 1];
      const yNext = +(Y_FRONT + next.lengthM).toFixed(5);
      bridgeGeoms.push({
        name: `bridge_rib_${i}`,
        type: 'capsule',
        fromto: [s.x, yBack, 0.028, next.x, yNext, 0.028],
        size: [0.0042],
        rgba: [0.62, 0.40, 0.21, 1],
        contype: 0,
        conaffinity: 0,
      });
    }
  }

  const pianoBridge: SceneNode = {
    id: 'piano_bridge',
    name: 'Curved Maple Soundboard Bridge',
    type: 'body',
    pos: [0, 0, 0],
    deformMaterial: 'hardwood',
    joints: [],
    geoms: bridgeGeoms,
    children: [],
  };

  // 3. Brass Capo d'Astro / Agraffe Bar (front string termination bearing on soundboard at y = Y_FRONT)
  const pianoAgraffeBar: SceneNode = {
    id: 'piano_agraffe_bar',
    name: 'Brass Capo d\'Astro Bar',
    type: 'body',
    pos: [0, Y_FRONT, 0],
    deformMaterial: 'softMetal',
    joints: [],
    geoms: [
      {
        name: 'agraffe_bar_saddle',
        type: 'box',
        size: [0.165, 0.006, 0.004],
        pos: [0, 0, 0.028], // Spans z = 0.024..0.032 (touches soundboard below & all 8 strings above)
        rgba: [0.80, 0.65, 0.26, 1],
        contype: 0,
        conaffinity: 0,
      },
    ],
    children: [],
  };

  // 4. Eight Graded-Length Tensioned Music-Wire Steel Strings (coupled to grand_piano_soundbox)
  const rawStrings: SceneNode[] = stringSpecs.map((s, i) => {
    const id = `piano_string_${i}`;
    const yBack = Y_FRONT + s.lengthM;
    const yMid = +((Y_FRONT + yBack) * 0.5).toFixed(5);
    const halfL = +(s.lengthM * 0.5).toFixed(5);
    return {
      id,
      name: `Steel Piano String (${s.note})`,
      type: 'body',
      pos: [s.x, yMid, STRING_LOCAL_Z],
      joints: [
        {
          name: `${id}_strike`,
          type: 'slide',
          axis: [0, 0, 1], // Vertical transverse deflection for grand piano hammers
          stiffness: 700,
          damping: 0.45,
          limited: true,
          range: [-0.005, 0.005],
        },
      ],
      geoms: [
        {
          name: `${id}_wire`,
          type: 'capsule',
          fromto: [0, -halfL, 0, 0, halfL, 0],
          size: [0.0011],
          density: 7850,
          solref: [0.004, 0.28],
          rgba: [0.84, 0.87, 0.92, 1],
        },
      ],
      acousticString: {
        material: 'steel',
        diameterMm: s.initDiamMm,
        tensionN: 60,
        pluckPos: +STRIKE_FRACTION.toFixed(4),
        polarizationAngleDeg: 18, // Vertical-dominant piano hammer excitation with subtle horizontal duplex sustain
        actionHeightMm: 6.5, // Clear of any fretboard buzz
        resonatorNodeId: soundbox.id,
      },
      children: [],
    };
  });

  // Attach bridge, agraffe bar, and raw strings first so tuneStringToPitch resolves exact coupled span
  soundbox.children = [pianoBridge, pianoAgraffeBar, ...rawStrings];

  const tunedStrings: SceneNode[] = rawStrings.map((raw, i) => {
    const targetHz = noteToHz(stringSpecs[i].note) ?? 261.63;
    const tuned = tuneStringToPitch(raw, targetHz, [soundbox]);
    return {
      ...tuned,
      joints: (tuned.joints ?? []).map((j) =>
        j.type === 'slide' ? { ...j, range: [-0.005, 0.005] as [number, number] } : j,
      ),
    };
  });

  soundbox.children = [pianoBridge, pianoAgraffeBar, ...tunedStrings];

  // 5. Eight Hinged Wool-Felt Grand Piano Hammers (aligned to exact 1/7.5 strike point of each string)
  const hammers: SceneNode[] = stringSpecs.map((s, i) => {
    const kin = hammerKinematics[i];
    return {
      id: `piano_hammer_${i}`,
      name: `Felt Piano Hammer (${s.note})`,
      type: 'body',
      pos: [s.x, HAMMER_PIVOT_Y, HAMMER_PIVOT_Z],
      deformMaterial: 'rubber', // Soft compliant wool-felt contact mechanics (E ≈ 50 MPa, τ_c ≈ 2 ms)
      joints: [
        {
          name: `piano_hammer_hinge_${i}`,
          type: 'hinge',
          axis: [1, 0, 0],
          pos: [0, 0, 0],
          stiffness: 0.28,
          springref: 2.0,
          damping: 0.0022,
          limited: true,
          range: [kin.minDeg, 35],
          hardStop: true,
        },
      ],
      geoms: [
        // Maple hammer shank (non-colliding so only the felt hammer crown strikes the steel string)
        {
          name: `hammer_shank_${i}`,
          type: 'capsule',
          fromto: [0, 0.010, 0, 0, +(kin.reachM - 0.007).toFixed(5), 0],
          size: [0.0022],
          density: 650,
          rgba: [0.76, 0.56, 0.34, 1],
          contype: 0,
          conaffinity: 0,
        },
        // Mahogany hammer core moulding (visual)
        {
          name: `hammer_core_${i}`,
          type: 'box',
          size: [0.0042, 0.0055, 0.0045],
          pos: [0, kin.reachM, 0.0035],
          rgba: [0.48, 0.22, 0.14, 1],
          role: 'visual',
        },
        // Colliding ivory wool-felt hammer crown aligned directly over string i at 1/7.5 span
        {
          name: `felt_hammer_head_${i}`,
          type: 'sphere',
          pos: [0, kin.reachM, HAMMER_HEAD_LOCAL_Z],
          size: [HAMMER_HEAD_R],
          density: 1200,
          solref: [0.010, 0.55],
          rgba: [0.95, 0.93, 0.87, 1],
        },
      ],
      children: [],
    };
  });

  // 6. Concert Grand Piano Ebony Case, Cast-Iron Gold Harp, Keyboard, Legs, Pedal Lyre & Open Propped Lid
  const ebony: [number, number, number, number] = [0.07, 0.07, 0.08, 1];
  const goldHarp: [number, number, number, number] = [0.80, 0.64, 0.25, 1];
  const brass: [number, number, number, number] = [0.88, 0.72, 0.28, 1];
  const ivory: [number, number, number, number] = [0.96, 0.94, 0.89, 1];
  const crimson: [number, number, number, number] = [0.68, 0.11, 0.14, 1];

  const caseGeoms: SceneGeom[] = [
    // Straight bass spine (left wall)
    {
      name: 'rim_bass_spine',
      type: 'box',
      size: [0.011, 0.264, 0.044],
      pos: [-0.193, 0.032, 0.256],
      rgba: ebony,
      contype: 0,
      conaffinity: 0,
    },
    // Straight treble cheek wall (right front)
    {
      name: 'rim_treble_cheek',
      type: 'box',
      size: [0.011, 0.142, 0.044],
      pos: [0.193, -0.090, 0.256],
      rgba: ebony,
      contype: 0,
      conaffinity: 0,
    },
    // Rear tail rim
    {
      name: 'rim_tail_back',
      type: 'box',
      size: [0.115, 0.011, 0.044],
      pos: [-0.086, 0.289, 0.256],
      rgba: ebony,
      contype: 0,
      conaffinity: 0,
    },
    // Classic grand piano curved bentside rim sweeping from tail down to treble cheek
    {
      name: 'rim_bentside_1',
      type: 'capsule',
      fromto: [0.025, 0.289, 0.256, 0.105, 0.225, 0.256],
      size: [0.011],
      rgba: ebony,
      contype: 0,
      conaffinity: 0,
    },
    {
      name: 'rim_bentside_2',
      type: 'capsule',
      fromto: [0.105, 0.225, 0.256, 0.162, 0.142, 0.256],
      size: [0.011],
      rgba: ebony,
      contype: 0,
      conaffinity: 0,
    },
    {
      name: 'rim_bentside_3',
      type: 'capsule',
      fromto: [0.162, 0.142, 0.256, 0.193, 0.052, 0.256],
      size: [0.011],
      rgba: ebony,
      contype: 0,
      conaffinity: 0,
    },
    // Front keybed & cheek blocks
    {
      name: 'piano_keybed',
      type: 'box',
      size: [0.204, 0.056, 0.018],
      pos: [0, -0.280, 0.230],
      rgba: ebony,
      contype: 0,
      conaffinity: 0,
    },
    {
      name: 'cheek_block_left',
      type: 'box',
      size: [0.014, 0.056, 0.032],
      pos: [-0.190, -0.280, 0.256],
      rgba: ebony,
      contype: 0,
      conaffinity: 0,
    },
    {
      name: 'cheek_block_right',
      type: 'box',
      size: [0.014, 0.056, 0.032],
      pos: [0.190, -0.280, 0.256],
      rgba: ebony,
      contype: 0,
      conaffinity: 0,
    },
    // Fallboard / nameboard & crimson keystrip behind the keys
    {
      name: 'piano_nameboard',
      type: 'box',
      size: [0.180, 0.012, 0.024],
      pos: [0, -0.244, 0.272],
      rgba: ebony,
      contype: 0,
      conaffinity: 0,
    },
    {
      name: 'crimson_keystrip',
      type: 'box',
      size: [0.176, 0.003, 0.004],
      pos: [0, -0.258, 0.254],
      rgba: crimson,
      contype: 0,
      conaffinity: 0,
    },
    // Hammer action rail spanning across the front above the agraffe bar
    {
      name: 'hammer_action_rail',
      type: 'box',
      size: [0.180, 0.008, 0.006],
      pos: [0, HAMMER_PIVOT_Y, HAMMER_PIVOT_Z],
      rgba: [0.28, 0.17, 0.10, 1],
      contype: 0,
      conaffinity: 0,
    },
    // Cast-iron gold harp frame struts, tuning pinblock & belly port trim
    {
      name: 'harp_pinblock_plate',
      type: 'box',
      size: [0.174, 0.018, 0.003],
      pos: [0, -0.196, 0.267],
      rgba: goldHarp,
      contype: 0,
      conaffinity: 0,
    },
    {
      name: 'harp_strut_bass',
      type: 'capsule',
      fromto: [-0.168, -0.192, 0.268, -0.168, 0.268, 0.268],
      size: [0.0055],
      rgba: goldHarp,
      contype: 0,
      conaffinity: 0,
    },
    {
      name: 'harp_strut_center',
      type: 'capsule',
      fromto: [-0.040, -0.192, 0.268, 0.010, 0.228, 0.268],
      size: [0.0050],
      rgba: goldHarp,
      contype: 0,
      conaffinity: 0,
    },
    {
      name: 'harp_strut_treble',
      type: 'capsule',
      fromto: [0.162, -0.192, 0.268, 0.162, 0.068, 0.268],
      size: [0.0050],
      rgba: goldHarp,
      contype: 0,
      conaffinity: 0,
    },
    // Brass tuning pins along the pinblock (one per string)
    ...stringSpecs.map((s, i) => ({
      name: `tuning_pin_${i}`,
      type: 'cylinder' as const,
      size: [0.0026, 0.007],
      pos: [s.x, -0.196, 0.274],
      rgba: [0.76, 0.78, 0.82, 1],
      contype: 0,
      conaffinity: 0,
    })),
    // Brass action flange brackets along the hammer rail
    ...stringSpecs.map((s, i) => ({
      name: `hammer_flange_${i}`,
      type: 'box' as const,
      size: [0.004, 0.009, 0.008],
      pos: [s.x, HAMMER_PIVOT_Y, HAMMER_PIVOT_Z],
      rgba: brass,
      contype: 0,
      conaffinity: 0,
    })),
    // Three tapered concert grand legs with brass ferrules & casters
    ...([
      [-0.165, -0.245],
      [0.165, -0.245],
      [-0.075, 0.235],
    ] as const).flatMap(([lx, ly], idx) => [
      {
        name: `piano_leg_${idx}`,
        type: 'box' as const,
        size: [0.015, 0.015, 0.095],
        pos: [lx, ly, 0.118],
        rgba: ebony,
        contype: 0,
        conaffinity: 0,
      },
      {
        name: `piano_caster_${idx}`,
        type: 'cylinder' as const,
        size: [0.011, 0.012],
        pos: [lx, ly, 0.012],
        rgba: brass,
        contype: 0,
        conaffinity: 0,
      },
    ]),
    // Pedal lyre & 3 brass pedals (una corda, sostenuto, sustain)
    {
      name: 'lyre_pillar_left',
      type: 'cylinder',
      fromto: [-0.042, -0.180, 0.048, -0.042, -0.180, 0.214],
      size: [0.006],
      rgba: ebony,
      contype: 0,
      conaffinity: 0,
    },
    {
      name: 'lyre_pillar_right',
      type: 'cylinder',
      fromto: [0.042, -0.180, 0.048, 0.042, -0.180, 0.214],
      size: [0.006],
      rgba: ebony,
      contype: 0,
      conaffinity: 0,
    },
    {
      name: 'lyre_pedal_box',
      type: 'box',
      size: [0.052, 0.016, 0.014],
      pos: [0, -0.180, 0.040],
      rgba: ebony,
      contype: 0,
      conaffinity: 0,
    },
    ...([-0.026, 0, 0.026] as const).map((px, idx) => ({
      name: `brass_pedal_${idx}`,
      type: 'box' as const,
      size: [0.006, 0.022, 0.003],
      pos: [px, -0.204, 0.036],
      rgba: brass,
      contype: 0,
      conaffinity: 0,
    })),
    // Open grand piano lid (hinged along the left bass spine at x = -0.193, z = 0.300, angled 32° open)
    {
      name: 'grand_lid_panel',
      type: 'box',
      size: [0.188, 0.252, 0.007],
      pos: [-0.035, 0.032, 0.402],
      euler: [0, -32, 0],
      rgba: ebony,
      contype: 0,
      conaffinity: 0,
    },
    // Brass lid prop stick supporting the open lid from the right treble rim
    {
      name: 'lid_prop_stick',
      type: 'cylinder',
      fromto: [0.186, -0.020, 0.296, 0.118, -0.020, 0.496],
      size: [0.0045],
      rgba: brass,
      contype: 0,
      conaffinity: 0,
    },
  ];

  // Add ivory white keys & ebony black keys (two visual octaves across the keybed)
  const numWhiteKeys = 16;
  const keySpanX = 0.344;
  const keyStep = keySpanX / numWhiteKeys;
  for (let k = 0; k < numWhiteKeys; k++) {
    const kx = +(-keySpanX * 0.5 + (k + 0.5) * keyStep).toFixed(4);
    caseGeoms.push({
      name: `white_key_${k}`,
      type: 'box',
      size: [+(keyStep * 0.44).toFixed(4), 0.034, 0.005],
      pos: [kx, -0.294, 0.253],
      rgba: ivory,
      contype: 0,
      conaffinity: 0,
    });
    // Authentic piano black-key 2-3 grouping (skip after E and B)
    const mod7 = k % 7;
    if (k < numWhiteKeys - 1 && mod7 !== 2 && mod7 !== 6) {
      caseGeoms.push({
        name: `black_key_${k}`,
        type: 'box',
        size: [+(keyStep * 0.27).toFixed(4), 0.021, 0.006],
        pos: [+(kx + keyStep * 0.5).toFixed(4), -0.281, 0.260],
        rgba: ebony,
        contype: 0,
        conaffinity: 0,
      });
    }
  }

  const pianoCase: SceneNode = {
    id: 'grand_piano_case',
    name: 'Concert Grand Piano Case & Lid',
    type: 'body',
    pos: [0, 0, 0],
    deformMaterial: 'hardwood',
    joints: [],
    geoms: caseGeoms,
    children: [],
  };

  return {
    nodes: [pianoCase, soundbox, ...hammers],
  };
})();

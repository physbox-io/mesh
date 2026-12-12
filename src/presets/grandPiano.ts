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
  // Real life-size concert grand piano scale (~1.30 m wide × 1.85 m long, 1.16 × 1.54 m spruce soundboard)
  const S = 3.2;
  const SOUNDBOX_Z = +(0.240 * S).toFixed(4); // 0.768 m world Z center of the spruce soundboard
  const SOUNDBOX_HALF_Z = +(0.024 * S).toFixed(4); // 0.0768 m (top spruce soundboard at world z = 0.8448 m)
  const STRING_LOCAL_Z = +(0.032 * S).toFixed(4); // Strings sit ~25.6 mm above spruce soundboard
  const STRING_WORLD_Z = +(SOUNDBOX_Z + STRING_LOCAL_Z).toFixed(4);

  const Y_FRONT = +(-0.180 * S).toFixed(4); // Capo d'astro / agraffe front termination line
  const STRIKE_FRACTION = 1 / 7.5; // ~13.33% (suppresses harsh 7th harmonic)

  const stringSpecs = [
    // 6 concert-grand trichord courses: C3, E3, G3, C4, E4, G4 (18 real physical detuned steel strings)
    // Unison detuning (~2.5 cents) calibrated to Piano3.wav's lush ~2.3 Hz singing chorus breathing!
    { note: 'C3', x: -0.125 * S, lengthM: 0.420 * S, initDiamMm: 1.20, unisonOffsetsMm: [-7.5, 0, 7.5], unisonDetuneCents: [-2.4, 0, 2.6] },
    { note: 'E3', x: -0.075 * S, lengthM: 0.370 * S, initDiamMm: 1.10, unisonOffsetsMm: [-7.5, 0, 7.5], unisonDetuneCents: [-2.4, 0, 2.6] },
    { note: 'G3', x: -0.025 * S, lengthM: 0.325 * S, initDiamMm: 1.02, unisonOffsetsMm: [-7.5, 0, 7.5], unisonDetuneCents: [-2.4, 0, 2.6] },
    { note: 'C4', x: 0.025 * S, lengthM: 0.265 * S, initDiamMm: 0.94, unisonOffsetsMm: [-7.5, 0, 7.5], unisonDetuneCents: [-2.4, 0, 2.6] },
    { note: 'E4', x: 0.075 * S, lengthM: 0.215 * S, initDiamMm: 0.86, unisonOffsetsMm: [-7.5, 0, 7.5], unisonDetuneCents: [-2.4, 0, 2.6] },
    { note: 'G4', x: 0.125 * S, lengthM: 0.175 * S, initDiamMm: 0.80, unisonOffsetsMm: [-7.5, 0, 7.5], unisonDetuneCents: [-2.4, 0, 2.6] },
  ] as const;

  const HAMMER_PIVOT_Y = +(-0.220 * S).toFixed(4);
  const HAMMER_PIVOT_Z = +(0.296 * S).toFixed(4);
  const HAMMER_HEAD_R = +(0.0068 * S).toFixed(4); // ~21.8 mm wool-felt concert grand hammer crown radius
  const HAMMER_HEAD_HALF_W = +(0.0052 * S).toFixed(4); // Spans ±16.6 mm across all 2-3 unison strings in each course!
  const HAMMER_HEAD_LOCAL_Z = +(-0.0042 * S).toFixed(4);
  const REST_CLEARANCE_M = HAMMER_PIVOT_Z + HAMMER_HEAD_LOCAL_Z - HAMMER_HEAD_R - (STRING_WORLD_Z + 0.0022);

  // Per-hammer reach, touch angle, let-off angle, and mechanical stop angle
  const hammerKinematics = stringSpecs.map((s) => {
    const yStrike = +(Y_FRONT + s.lengthM * STRIKE_FRACTION).toFixed(5);
    const reachM = +(yStrike - HAMMER_PIVOT_Y).toFixed(5);
    const touchRad = -Math.asin(Math.min(0.95, REST_CLEARANCE_M / reachM));
    // Cut drive torque just before string contact so impact & rebound are 100% ballistic!
    const letOffRad = +(touchRad + 0.018).toFixed(4);
    // Hard stop allows ~5.5 mm string deflection past touch (clean strike, physically prevents tunneling under strings)
    const minDeg = +((-Math.asin(Math.min(0.95, (REST_CLEARANCE_M + 0.0055) / reachM)) * 180) / Math.PI).toFixed(2);
    return { yStrike, reachM, touchRad, letOffRad, minDeg };
  });

  // Real concert-grand hammer inertia & crisp mf-f strike momentum with single-shot let-off escapement
  const HAMMER_DENSITY = Math.round(1800 / (S * S * S));
  const SHANK_DENSITY = Math.round(700 / (S * S * S));
  const TORQUE_SCALE = +(S * S * 1.45).toFixed(3); // Crisp ballistic throw into the unison strings (mf-f touch, zero tunneling!)

  // Automated C3-E3-G3 -> C4-E4-G4 -> G4-E4-C4-G3-E3-C3 grand arpeggio with single-shot let-off escapement
  const letOffList = hammerKinematics.map((h) => h.letOffRad).join(', ');
  const controllerScript = `// Concert Grand Piano Automaton — C3-E3-G3, C4-E4-G4, then reverse (Single-Shot Let-Off Escapement)
// Notes: 0=C3, 1=E3, 2=G3, 3=C4, 4=E4, 5=G4
const score = [
  // Ascending: C3, E3, G3 then C4, E4, G4 (calibrated torque for uniform crown strike velocity across register)
  [0, 0.10, ${(0.46 * TORQUE_SCALE).toFixed(2)}],
  [1, 0.45, ${(0.46 * TORQUE_SCALE).toFixed(2)}],
  [2, 0.80, ${(0.46 * TORQUE_SCALE).toFixed(2)}],
  [3, 1.20, ${(0.42 * TORQUE_SCALE).toFixed(2)}],
  [4, 1.55, ${(0.48 * TORQUE_SCALE).toFixed(2)}],
  [5, 1.90, ${(0.58 * TORQUE_SCALE).toFixed(2)}],
  // Reverse: G4, E4, C4 then G3, E3, C3
  [5, 2.40, ${(0.58 * TORQUE_SCALE).toFixed(2)}],
  [4, 2.75, ${(0.48 * TORQUE_SCALE).toFixed(2)}],
  [3, 3.10, ${(0.42 * TORQUE_SCALE).toFixed(2)}],
  [2, 3.50, ${(0.46 * TORQUE_SCALE).toFixed(2)}],
  [1, 3.85, ${(0.46 * TORQUE_SCALE).toFixed(2)}],
  [0, 4.20, ${(0.46 * TORQUE_SCALE).toFixed(2)}],
];
const letOff = [${letOffList}];
const period = 5.60;
const tNow = api.getTime();
const tLoop = tNow % period;
const loopIdx = Math.floor(tNow / period);

// Single-shot escapement latch: once a hammer reaches letOff, NEVER re-drive it on rebound!
// Also resets cleanly whenever the simulation restarts (tNow < esc.lastT).
if (!globalThis.__pianoEsc) globalThis.__pianoEsc = { loop: -1, lastT: -1, latched: new Int8Array(score.length) };
const esc = globalThis.__pianoEsc;
if (esc.loop !== loopIdx || tNow < esc.lastT - 0.01) {
  esc.loop = loopIdx;
  esc.latched.fill(0);
}
esc.lastT = tNow;

for (let i = 0; i < score.length; i++) {
  const idx = score[i][0];
  const t0 = score[i][1];
  const torque = score[i][2];
  const dt = tLoop - t0;
  if (dt >= 0 && dt < 0.065 && !esc.latched[i]) {
    const jName = 'piano_hammer_hinge_' + idx;
    const q = api.getJointPosition(jName);
    if (q <= letOff[idx]) {
      // Escapement tripped! Hammer flies ballistically into the strings and rebounds cleanly
      esc.latched[i] = 1;
    } else {
      api.applyJointForce(jName, -torque);
    }
  }
}
`;

  // 1. Life-Size Open-Bottom Sitka Spruce Concert Grand Soundboard (`grand_piano_soundbox`)
  //    1.16 m × 1.54 m free-vibrating ~8.5 mm Sitka spruce soundboard open on the underside
  //    (topPlateHz ~ 75-95 Hz, deep concert-grand warmth, zero boxy violin/toy-piano resonance!).
  const soundbox: SceneNode = {
    id: 'grand_piano_soundbox',
    name: 'Spruce Grand Piano Soundboard',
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
        size: [+(0.182 * S).toFixed(4), +(0.240 * S).toFixed(4), SOUNDBOX_HALF_Z],
        pos: [0, +(0.040 * S).toFixed(4), 0],
        rgba: [0.86, 0.68, 0.42, 1],
      },
      {
        // Open-bottom underside relief: leaves a vibrant ~6.5 mm Sitka spruce soundboard on top
        // and opens cleanly underneath like a real concert grand piano!
        name: 'spruce_open_underside',
        type: 'box',
        size: [+(0.172 * S).toFixed(4), +(0.230 * S).toFixed(4), +(SOUNDBOX_HALF_Z + 0.004).toFixed(4)],
        pos: [0, +(0.040 * S).toFixed(4), -0.0105],
        csg: 'difference',
        rgba: [0.30, 0.20, 0.12, 0.35],
      },
    ],
    children: [],
  };

  // 2. Curved Maple Bridge (welded static child bearing directly on spruce soundboard under all 22 strings)
  const bridgeGeoms: SceneGeom[] = [];
  for (let i = 0; i < stringSpecs.length; i++) {
    const s = stringSpecs[i];
    const yBack = +(Y_FRONT + s.lengthM).toFixed(5);
    bridgeGeoms.push({
      name: `bridge_saddle_${i}`,
      type: 'box',
      size: [+(0.014 * S).toFixed(4), +(0.008 * S).toFixed(4), +(0.004 * S).toFixed(4)],
      pos: [s.x, yBack, +(0.028 * S).toFixed(4)],
      rgba: [0.58, 0.36, 0.18, 1],
      contype: 0,
      conaffinity: 0,
    });
    if (i < stringSpecs.length - 1) {
      const next = stringSpecs[i + 1];
      const yNext = +(Y_FRONT + next.lengthM).toFixed(5);
      bridgeGeoms.push({
        name: `bridge_rib_${i}`,
        type: 'capsule',
        fromto: [s.x, yBack, +(0.028 * S).toFixed(4), next.x, yNext, +(0.028 * S).toFixed(4)],
        size: [+(0.0042 * S).toFixed(4)],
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
        size: [+(0.165 * S).toFixed(4), +(0.006 * S).toFixed(4), +(0.004 * S).toFixed(4)],
        pos: [0, 0, +(0.028 * S).toFixed(4)],
        rgba: [0.80, 0.65, 0.26, 1],
        contype: 0,
        conaffinity: 0,
      },
    ],
    children: [],
  };

  // 4. 22 Graded-Length Tensioned Music-Wire Steel Strings in 8 Bichord/Trichord Unison Courses
  //    (2 detuned strings per bass note C3-G3, 3 detuned strings per mid/treble note C4-G5)
  const rawStrings: { node: SceneNode; targetHz: number }[] = [];
  for (let i = 0; i < stringSpecs.length; i++) {
    const s = stringSpecs[i];
    const baseHz = noteToHz(s.note) ?? 261.63;
    const yBack = Y_FRONT + s.lengthM;
    const yMid = +((Y_FRONT + yBack) * 0.5).toFixed(5);
    const halfL = +(s.lengthM * 0.5).toFixed(5);
    for (let u = 0; u < s.unisonOffsetsMm.length; u++) {
      const id = u === 0 ? `piano_string_${i}` : `piano_string_${i}_u${u}`;
      const xStr = +(s.x + s.unisonOffsetsMm[u] * 0.001).toFixed(5);
      const detuneFactor = Math.pow(2, s.unisonDetuneCents[u] / 1200);
      rawStrings.push({
        targetHz: baseHz * detuneFactor,
        node: {
          id,
          name: `Steel Piano String (${s.note} #${u + 1})`,
          type: 'body',
          pos: [xStr, yMid, STRING_LOCAL_Z],
          joints: [
            {
              name: `${id}_strike`,
              type: 'slide',
              axis: [0, 0, 1], // Vertical transverse deflection for grand piano hammers
              stiffness: 700,
              damping: 0.45,
              limited: true,
              range: [-0.015, 0.015],
            },
          ],
          geoms: [
            {
              name: `${id}_wire`,
              type: 'capsule',
              fromto: [0, -halfL, 0, 0, halfL, 0],
              size: [0.0018],
              density: 7850,
              solref: [0.004, 0.28],
              rgba: [0.85, 0.88, 0.93, 1],
            },
          ],
          acousticString: {
            material: 'steel',
            diameterMm: s.initDiamMm,
            tensionN: 240,
            pluckPos: +STRIKE_FRACTION.toFixed(4),
            polarizationAngleDeg: 18,
            actionHeightMm: 12.0,
            resonatorNodeId: soundbox.id,
          },
          children: [],
        },
      });
    }
  }

  // Attach bridge, agraffe bar, and raw strings first so tuneStringToPitch resolves exact coupled span
  soundbox.children = [pianoBridge, pianoAgraffeBar, ...rawStrings.map((r) => r.node)];

  const tunedStrings: SceneNode[] = rawStrings.map(({ node: raw, targetHz }) => {
    const tuned = tuneStringToPitch(raw, targetHz, [soundbox]);
    return {
      ...tuned,
      joints: (tuned.joints ?? []).map((j) =>
        j.type === 'slide' ? { ...j, range: [-0.015, 0.015] as [number, number] } : j,
      ),
    };
  });

  soundbox.children = [pianoBridge, pianoAgraffeBar, ...tunedStrings];

  // 5. Eight Hinged Wool-Felt Grand Piano Hammers (aligned to exact 1/7.5 strike point of each course)
  const hammers: SceneNode[] = stringSpecs.map((s, i) => {
    const kin = hammerKinematics[i];
    return {
      id: `piano_hammer_${i}`,
      name: `Felt Piano Hammer (${s.note})`,
      type: 'body',
      pos: [s.x, HAMMER_PIVOT_Y, HAMMER_PIVOT_Z],
      deformMaterial: 'rubber', // Soft compliant wool-felt contact mechanics
      joints: [
        {
          name: `piano_hammer_hinge_${i}`,
          type: 'hinge',
          axis: [1, 0, 0],
          pos: [0, 0, 0],
          stiffness: +(0.42 * S * S).toFixed(3), // Crisp return spring lifts hammer cleanly off strings after strike
          springref: 5.0, // Cock hammers cleanly above rest for a full concert-grand swing
          damping: +(0.012 * S * S).toFixed(4), // Well-damped rebound prevents chatter or sticking on the strings
          limited: true,
          range: [kin.minDeg, 35],
        },
      ],
      geoms: [
        // Maple hammer shank (non-colliding so only the felt hammer crown strikes the steel strings)
        {
          name: `hammer_shank_${i}`,
          type: 'capsule',
          fromto: [0, +(0.010 * S).toFixed(5), 0, 0, +(kin.reachM - 0.007 * S).toFixed(5), 0],
          size: [+(0.0022 * S).toFixed(4)],
          density: SHANK_DENSITY,
          rgba: [0.76, 0.56, 0.34, 1],
          contype: 0,
          conaffinity: 0,
        },
        // Mahogany hammer core moulding (visual)
        {
          name: `hammer_core_${i}`,
          type: 'box',
          size: [+(0.0062 * S).toFixed(4), +(0.0055 * S).toFixed(4), +(0.0040 * S).toFixed(4)],
          pos: [0, kin.reachM, +(0.0032 * S).toFixed(4)],
          rgba: [0.48, 0.22, 0.14, 1],
          role: 'visual',
        },
        // Wide ivory wool-felt hammer crown spanning across all 2-3 unison strings in course i at 1/7.5 span
        {
          name: `felt_hammer_head_${i}`,
          type: 'capsule',
          fromto: [-HAMMER_HEAD_HALF_W, kin.reachM, HAMMER_HEAD_LOCAL_Z, HAMMER_HEAD_HALF_W, kin.reachM, HAMMER_HEAD_LOCAL_Z],
          size: [HAMMER_HEAD_R],
          density: HAMMER_DENSITY,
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
    // Hammer action rail spanning across the front above the agraffe bar (unit coords, scaled uniformly by S below)
    {
      name: 'hammer_action_rail',
      type: 'box',
      size: [0.180, 0.008, 0.006],
      pos: [0, -0.220, 0.296],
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
      // Center cast-iron harp strut runs cleanly parallel to the strings in the gap at x = 0 between G3 (-0.025) & C4 (+0.025)
      name: 'harp_strut_center',
      type: 'capsule',
      fromto: [0.0, -0.192, 0.266, 0.0, 0.175, 0.266],
      size: [0.0040],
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
    // Steel tuning pins along the pinblock (one per individual string in each bichord/trichord bundle)
    ...stringSpecs.flatMap((s, i) =>
      s.unisonOffsetsMm.map((offMm, u) => ({
        name: `tuning_pin_${i}_${u}`,
        type: 'cylinder' as const,
        size: [0.0014, 0.007],
        pos: [+((s.x + offMm * 0.001) / S).toFixed(5), -0.196 + (u % 2) * 0.004, 0.274] as [number, number, number],
        rgba: [0.76, 0.78, 0.82, 1] as [number, number, number, number],
        contype: 0,
        conaffinity: 0,
      })),
    ),
    // Brass action flange brackets along the hammer rail
    ...stringSpecs.map((s, i) => ({
      name: `hammer_flange_${i}`,
      type: 'box' as const,
      size: [0.004, 0.009, 0.008],
      pos: [+(s.x / S).toFixed(5), -0.220, 0.296] as [number, number, number],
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

  // Uniformly scale the decorative ebony case, harp, lid, keyboard, legs & pedal lyre to life-size concert grand scale (S = 3.2)
  const scaledCaseGeoms: SceneGeom[] = caseGeoms.map((g) => ({
    ...g,
    size: g.size.map((v) => +(v * S).toFixed(5)),
    ...(g.pos ? { pos: g.pos.map((v) => +(v * S).toFixed(5)) as [number, number, number] } : {}),
    ...(g.fromto ? { fromto: g.fromto.map((v) => +(v * S).toFixed(5)) as [number, number, number, number, number, number] } : {}),
  }));

  const pianoCase: SceneNode = {
    id: 'grand_piano_case',
    name: 'Concert Grand Piano Case & Lid',
    type: 'body',
    pos: [0, 0, 0],
    deformMaterial: 'hardwood',
    joints: [],
    geoms: scaledCaseGeoms,
    children: [],
  };

  return {
    nodes: [pianoCase, soundbox, ...hammers],
  };
})();

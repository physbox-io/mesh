import type { SceneGeom, SceneGraph, SceneNode } from '../types/scene';

/**
 * Shaker & Granular Percussion Automaton (`shaker_percussion`):
 * Showcases real-time PhISEM granular idiophone synthesis (`acousticShaker`) driven by
 * live 3D kinematics (dv/dt acceleration, da/dt jerk, angular rate, and gravity tilt):
 *   1. Left (`x = -0.32 m`): Hollow CSG Gourd Maraca on a motorized wrist-shake pivot,
 *      playing crisp rhythmic 8th-note double-attack ("ch-shh") bursts.
 *   2. Center (`x = 0.00 m`): Hollow CSG Bamboo Rainstick (480 mm) on a motorized tilt
 *      cradle, smoothly rocking ±55° so gravity drives a sustained cascading seed stream.
 *   3. Right (`x = +0.34 m`): Hollow CSG Maple Concert Tambourine with 8 slotted cutouts
 *      and 16 real brass jingle disc pairs around the rim, delivering shimmering backbeat
 *      shakes and high-Q metallic jingle clatter.
 */
export const shakerPercussionPreset: SceneGraph = (() => {
  const controllerScript = `// Rhythmic 4.0 s granular percussion showcase:
// - Maraca: rhythmic 8th-note wrist shakes with crisp reversal acceleration bursts
// - Rainstick: slow continuous ±52° gravity tilt cascade
// - Tambourine: accented backbeat shakes on beats 2 & 4
const t = api.getTime();
const period = 4.0;
const tLoop = t % period;

// 1. Maraca: tight 16th-note Latin groove (strong - weak - medium - weak every 0.14 s)
//    with a snappy flick (first 45%) followed by a clean hold (last 55%) so each "TSSH-ts-tsh-ts" breathes!
const qMaraca = api.getJointPosition('maraca_shake_hinge');
const vMaraca = api.getJointVelocity('maraca_shake_hinge');
const stepDur = 0.14;
const stepIdx = Math.floor(t / stepDur) % 4;
const stepU = (t % stepDur) / stepDur;
const accents = [0.48, 0.15, 0.31, 0.14];
const dir = stepIdx % 2 === 0 ? 1 : -1;
const flick = stepU < 0.46 ? 0.5 * (1 - Math.cos((2 * Math.PI * stepU) / 0.46)) : 0.0;
const maracaTarget = dir * accents[stepIdx] * flick;
api.applyJointForce('maraca_shake_hinge', 9.5 * (maracaTarget - qMaraca) - 0.26 * vMaraca);

// 2. Rainstick: slow smooth tilt from -52° to +52° so |sin(tilt)| drives crisp seed cascade
const qRain = api.getJointPosition('rainstick_tilt_hinge');
const vRain = api.getJointVelocity('rainstick_tilt_hinge');
const rainTarget = 0.88 * Math.sin((2 * Math.PI * t) / 6.0);
api.applyJointForce('rainstick_tilt_hinge', 18.0 * (rainTarget - qRain) - 1.2 * vRain);

// 3. Tambourine: crisp backbeat "CHING-ch!" snap + quick shimmer rebound on beats 2 & 4,
//    then cleanly still so the 12 brass zill modes ring & chatter naturally into the rest
const qTamb = api.getJointPosition('tambourine_shake_hinge');
const vTamb = api.getJointVelocity('tambourine_shake_hinge');
const beatPhase = tLoop % 1.12;
let tambTarget = 0.0;
if (beatPhase >= 0.56 && beatPhase < 0.635) {
  const u = (beatPhase - 0.56) / 0.075;
  tambTarget = 0.42 * 0.5 * (1 - Math.cos(2 * Math.PI * u));
} else if (beatPhase >= 0.68 && beatPhase < 0.745) {
  const u = (beatPhase - 0.68) / 0.065;
  tambTarget = -0.22 * 0.5 * (1 - Math.cos(2 * Math.PI * u));
}
api.applyJointForce('tambourine_shake_hinge', 42.0 * (tambTarget - qTamb) - 0.42 * vTamb);
`;

  // -------------------------------------------------------------------------
  // 1. Hollow CSG Gourd Maraca (Left: x = -0.44 m)
  // -------------------------------------------------------------------------
  const maracaStand: SceneNode = {
    id: 'maraca_stand',
    name: 'Maraca Stand',
    pos: [-0.44, 0, 0],
    deformMaterial: 'hardwood',
    joints: [],
    geoms: [
      {
        name: 'maraca_base',
        type: 'cylinder',
        size: [0.068, 0.012],
        pos: [0, 0, 0.012],
        rgba: [0.22, 0.16, 0.11, 1],
      },
      {
        name: 'maraca_post',
        type: 'cylinder',
        size: [0.011, 0.095],
        pos: [0, -0.032, 0.115],
        rgba: [0.32, 0.34, 0.38, 1],
      },
      {
        name: 'maraca_pivot_pin',
        type: 'cylinder',
        size: [0.008, 0.024],
        pos: [0, -0.012, 0.205],
        euler: [90, 0, 0],
        contype: 0,
        conaffinity: 0,
        rgba: [0.55, 0.58, 0.62, 1],
      },
    ],
    script: controllerScript,
    children: [
      {
        id: 'maraca_shaker',
        name: 'Gourd Maraca',
        pos: [0, 0, 0.205],
        csgEnabled: true,
        collision: 'hull',
        deformMaterial: 'hardwood',
        mass: 0.18,
        acousticShaker: {
          kind: 'maraca',
          grainCount: 110,
          grainMaterial: 'seed',
          shellMaterial: 'gourd',
          fillFraction: 0.28,
          shakerSensitivity: 1.2,
          shakerBrightness: 0.78,
          shakerDamping: 1.15,
        },
        joints: [
          {
            name: 'maraca_shake_hinge',
            type: 'hinge',
            axis: [0, 1, 0],
            pos: [0, 0, 0],
            limited: true,
            range: [-50, 50],
            damping: 0.08,
          },
        ],
        geoms: [
          // Turned hardwood handle rising from wrist pivot
          {
            name: 'maraca_handle',
            type: 'cylinder',
            size: [0.012, 0.062],
            pos: [0, 0, 0.058],
            rgba: [0.52, 0.31, 0.16, 1],
          },
          // Outer gourd shell
          {
            name: 'maraca_gourd_outer',
            type: 'ellipsoid',
            size: [0.044, 0.044, 0.056],
            pos: [0, 0, 0.162],
            rgba: [0.80, 0.56, 0.24, 1],
          },
          // Real hollow interior cavity via CSG difference
          {
            name: 'maraca_gourd_cavity',
            type: 'ellipsoid',
            size: [0.037, 0.037, 0.049],
            pos: [0, 0, 0.162],
            csg: 'difference',
            rgba: [0.45, 0.28, 0.12, 1],
          },
        ],
        children: [],
      },
    ],
  };

  // -------------------------------------------------------------------------
  // 2. Hollow CSG Bamboo Rainstick (Center: x = 0.00 m)
  // -------------------------------------------------------------------------
  const rainstickGeoms: SceneGeom[] = [
    // Outer bamboo tube along X (480 mm long, Ø56 mm)
    {
      name: 'rainstick_tube_outer',
      type: 'cylinder',
      size: [0.028, 0.240],
      pos: [0, 0, 0],
      euler: [0, 90, 0],
      rgba: [0.76, 0.64, 0.36, 1],
    },
    // Real hollow bore via CSG difference (sealed at both ends by 10 mm bamboo end plugs)
    {
      name: 'rainstick_tube_cavity',
      type: 'cylinder',
      size: [0.022, 0.230],
      pos: [0, 0, 0],
      euler: [0, 90, 0],
      csg: 'difference',
      rgba: [0.52, 0.42, 0.22, 1],
    },
  ];
  // Decorative + structural bamboo node rings seated flush around the tube
  for (let i = -2; i <= 2; i++) {
    rainstickGeoms.push({
      name: `rainstick_node_ring_${i + 3}`,
      type: 'cylinder',
      size: [0.0298, 0.005],
      pos: [i * 0.092, 0, 0],
      euler: [0, 90, 0],
      rgba: [0.56, 0.44, 0.22, 1],
    });
  }

  const rainstickStand: SceneNode = {
    id: 'rainstick_stand',
    name: 'Rainstick Cradle',
    pos: [0, 0, 0],
    deformMaterial: 'hardwood',
    joints: [],
    geoms: [
      {
        name: 'rainstick_base',
        type: 'box',
        size: [0.085, 0.068, 0.012],
        pos: [0, 0, 0.012],
        rgba: [0.22, 0.16, 0.11, 1],
      },
      {
        name: 'rainstick_yoke_back',
        type: 'box',
        size: [0.016, 0.010, 0.145],
        pos: [0, -0.048, 0.165],
        rgba: [0.36, 0.26, 0.17, 1],
      },
      {
        name: 'rainstick_yoke_front',
        type: 'box',
        size: [0.016, 0.010, 0.145],
        pos: [0, 0.048, 0.165],
        rgba: [0.36, 0.26, 0.17, 1],
      },
      {
        name: 'rainstick_axle',
        type: 'cylinder',
        size: [0.007, 0.048],
        pos: [0, 0, 0.295],
        euler: [90, 0, 0],
        contype: 0,
        conaffinity: 0,
        rgba: [0.58, 0.60, 0.64, 1],
      },
    ],
    children: [
      {
        id: 'bamboo_rainstick',
        name: 'Bamboo Rainstick',
        pos: [0, 0, 0.295],
        csgEnabled: true,
        collision: 'hull',
        deformMaterial: 'softwood',
        mass: 0.36,
        acousticShaker: {
          kind: 'rainstick',
          grainCount: 360,
          grainMaterial: 'seed',
          shellMaterial: 'bamboo',
          fillFraction: 0.34,
          shakerSensitivity: 1.25,
          shakerBrightness: 0.58,
          shakerDamping: 0.95,
        },
        joints: [
          {
            name: 'rainstick_tilt_hinge',
            type: 'hinge',
            axis: [0, 1, 0],
            pos: [0, 0, 0],
            limited: true,
            range: [-75, 75],
            damping: 0.15,
          },
        ],
        geoms: rainstickGeoms,
        children: [],
      },
    ],
  };

  // -------------------------------------------------------------------------
  // 3. Hollow CSG Concert Tambourine with Brass Jingle Pairs (Right: x = +0.34 m)
  // -------------------------------------------------------------------------
  const tambRadiusOuter = 0.112;
  const tambRadiusInner = 0.100;
  const tambHalfH = 0.022;
  const tambCenterZ = 0.118;

  const tambGeoms: SceneGeom[] = [
    // Ergonomic grip lug connecting the rim to the hinge pivot
    {
      name: 'tambourine_grip',
      type: 'box',
      size: [0.014, 0.020, 0.022],
      pos: [0, 0, 0.014],
      rgba: [0.56, 0.36, 0.19, 1],
    },
    // Maple frame hoop (standing upright in X-Z plane, cylinder axis along Y)
    {
      name: 'tambourine_frame_outer',
      type: 'cylinder',
      size: [tambRadiusOuter, tambHalfH],
      pos: [0, 0, tambCenterZ],
      euler: [90, 0, 0],
      rgba: [0.74, 0.54, 0.31, 1],
    },
    // Real hollow interior cutout via CSG difference
    {
      name: 'tambourine_frame_inner',
      type: 'cylinder',
      size: [tambRadiusInner, tambHalfH + 0.004],
      pos: [0, 0, tambCenterZ],
      euler: [90, 0, 0],
      csg: 'difference',
      rgba: [0.55, 0.38, 0.20, 1],
    },
  ];

  // 8 pairs of real brass jingle discs mounted around the hoop circumference (skipping bottom grip angle)
  const jingleAnglesDeg = [-140, -100, -60, -20, 20, 60, 100, 140];
  for (let i = 0; i < jingleAnglesDeg.length; i++) {
    const rad = (jingleAnglesDeg[i] * Math.PI) / 180;
    const rMid = (tambRadiusOuter + tambRadiusInner) * 0.5;
    const jx = rMid * Math.sin(rad);
    const jz = tambCenterZ + rMid * Math.cos(rad);
    // Jingle disc pair seated in the rim (oriented radially tangent to hoop)
    tambGeoms.push(
      {
        name: `jingle_pair_${i + 1}_a`,
        type: 'cylinder',
        size: [0.017, 0.0014],
        pos: [jx, -0.0045, jz],
        euler: [90, 0, 0],
        rgba: [0.92, 0.76, 0.28, 1],
      },
      {
        name: `jingle_pair_${i + 1}_b`,
        type: 'cylinder',
        size: [0.017, 0.0014],
        pos: [jx, 0.0045, jz],
        euler: [90, 0, 0],
        rgba: [0.95, 0.80, 0.32, 1],
      },
    );
  }

  const tambourineStand: SceneNode = {
    id: 'tambourine_stand',
    name: 'Tambourine Stand',
    pos: [0.44, 0, 0],
    deformMaterial: 'hardwood',
    joints: [],
    geoms: [
      {
        name: 'tambourine_base',
        type: 'cylinder',
        size: [0.072, 0.012],
        pos: [0, 0, 0.012],
        rgba: [0.22, 0.16, 0.11, 1],
      },
      {
        name: 'tambourine_post',
        type: 'cylinder',
        size: [0.011, 0.075],
        pos: [0, 0, 0.098],
        rgba: [0.32, 0.34, 0.38, 1],
      },
      {
        name: 'tambourine_pivot_collar',
        type: 'cylinder',
        size: [0.010, 0.014],
        pos: [0, 0, 0.184],
        contype: 0,
        conaffinity: 0,
        rgba: [0.55, 0.58, 0.62, 1],
      },
    ],
    children: [
      {
        id: 'concert_tambourine',
        name: 'Concert Tambourine',
        pos: [0, 0, 0.195],
        csgEnabled: true,
        collision: 'hull',
        deformMaterial: 'hardwood',
        mass: 0.28,
        acousticShaker: {
          kind: 'tambourine',
          grainCount: 16,
          grainMaterial: 'brass',
          shellMaterial: 'wood',
          fillFraction: 0.22,
          shakerSensitivity: 1.1,
          shakerBrightness: 0.65,
          shakerDamping: 0.9,
        },
        joints: [
          {
            name: 'tambourine_shake_hinge',
            type: 'hinge',
            axis: [1, 0, 0],
            pos: [0, 0, 0],
            limited: true,
            range: [-40, 40],
            damping: 0.08,
          },
        ],
        geoms: tambGeoms,
        children: [],
      },
    ],
  };

  return {
    name: 'Shaker & Granular Percussion',
    nodes: [maracaStand, rainstickStand, tambourineStand],
  };
})();

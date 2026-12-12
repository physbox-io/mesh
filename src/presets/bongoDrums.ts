import type { SceneGeom, SceneGraph, SceneNode } from '../types/scene';
import { noteToHz, tuneMembraneToPitch } from '../utils/acousticTuning';

/**
 * Builds a watertight, outward-wound closed conical frustum mesh centered at the origin:
 *   - Top cap at z = +halfH with radius `rTop`
 *   - Bottom cap at z = -halfH with radius `rBot`
 * Returns BOTH MuJoCo Z-up `renderVertices` and Three.js Y-up `vertices` (`[x, z, -y]`)
 * so `dynamic: true` mesh geoms render and raycast identically.
 */
function buildConicalFrustumMesh(
  rTop: number,
  rBot: number,
  halfH: number,
  segs = 28,
): { vertices: number[]; renderVertices: number[]; faces: number[] } {
  const renderVertices: number[] = [];
  const vertices: number[] = [];
  const faces: number[] = [];

  const pushVert = (x: number, y: number, z: number): number => {
    const idx = renderVertices.length / 3;
    const vx = +x.toFixed(5);
    const vy = +y.toFixed(5);
    const vz = +z.toFixed(5);
    renderVertices.push(vx, vy, vz);
    vertices.push(vx, vz, -vy);
    return idx;
  };

  // Top ring: 0 .. segs-1, Bottom ring: segs .. 2*segs-1
  for (let s = 0; s < segs; s++) {
    const ang = (s / segs) * Math.PI * 2;
    pushVert(rTop * Math.cos(ang), rTop * Math.sin(ang), halfH);
  }
  for (let s = 0; s < segs; s++) {
    const ang = (s / segs) * Math.PI * 2;
    pushVert(rBot * Math.cos(ang), rBot * Math.sin(ang), -halfH);
  }
  const topCenter = pushVert(0, 0, halfH);
  const botCenter = pushVert(0, 0, -halfH);

  for (let s = 0; s < segs; s++) {
    const sNext = (s + 1) % segs;
    const t0 = s;
    const t1 = sNext;
    const b0 = segs + s;
    const b1 = segs + sNext;

    // Side wall quad (outward radial normal)
    faces.push(t0, b0, b1, t0, b1, t1);
    // Top cap (+Z outward normal)
    faces.push(topCenter, t0, t1);
    // Bottom cap (-Z outward normal)
    faces.push(botCenter, b1, b0);
  }

  return { vertices, renderVertices, faces };
}

/**
 * Builds a watertight, outward-wound hollow circular ring (annulus) mesh centered at the origin,
 * used for chrome top counterhoops and open-bottom backing rings so the open bongo bore is never plugged.
 */
function buildHollowRingMesh(
  rOuter: number,
  rInner: number,
  halfH: number,
  segs = 28,
): { vertices: number[]; renderVertices: number[]; faces: number[] } {
  const renderVertices: number[] = [];
  const vertices: number[] = [];
  const faces: number[] = [];

  const pushVert = (x: number, y: number, z: number): number => {
    const idx = renderVertices.length / 3;
    const vx = +x.toFixed(5);
    const vy = +y.toFixed(5);
    const vz = +z.toFixed(5);
    renderVertices.push(vx, vy, vz);
    vertices.push(vx, vz, -vy);
    return idx;
  };

  // Rings: 0 = top outer, 1 = bot outer, 2 = top inner, 3 = bot inner
  const radii = [rOuter, rOuter, rInner, rInner];
  const zs = [halfH, -halfH, halfH, -halfH];
  for (let rIdx = 0; rIdx < 4; rIdx++) {
    const r = radii[rIdx];
    const z = zs[rIdx];
    for (let s = 0; s < segs; s++) {
      const ang = (s / segs) * Math.PI * 2;
      pushVert(r * Math.cos(ang), r * Math.sin(ang), z);
    }
  }

  const v = (ring: number, s: number) => ring * segs + (s % segs);
  for (let s = 0; s < segs; s++) {
    const s1 = s + 1;
    // Outer wall (outward radial)
    faces.push(v(0, s), v(1, s), v(1, s1), v(0, s), v(1, s1), v(0, s1));
    // Inner wall (inward radial toward axis)
    faces.push(v(2, s), v(2, s1), v(3, s1), v(2, s), v(3, s1), v(3, s));
    // Top annulus (+Z)
    faces.push(v(2, s), v(0, s), v(0, s1), v(2, s), v(0, s1), v(2, s1));
    // Bottom annulus (-Z)
    faces.push(v(1, s), v(3, s), v(3, s1), v(1, s), v(3, s1), v(1, s1));
  }

  return { vertices, renderVertices, faces };
}

/**
 * Builds visual chrome tuning lugs & tension rods around a tapered bongo shell.
 */
function buildBongoHardwareGeoms(
  prefix: string,
  rTop: number,
  rBot: number,
  halfH: number,
  anglesDeg: readonly number[],
): SceneGeom[] {
  const topHoopMesh = buildHollowRingMesh(rTop + 0.005, rTop - 0.001, 0.0065, 28);
  const botRingMesh = buildHollowRingMesh(rBot + 0.004, rBot - 0.002, 0.005, 28);
  const geoms: SceneGeom[] = [
    // Chrome top comfort-curve rim hoop (hollow ring so bore stays 100% open)
    {
      name: `${prefix}_top_hoop`,
      type: 'mesh',
      size: [1],
      pos: [0, 0, +(halfH + 0.005).toFixed(4)],
      dynamic: true,
      vertices: topHoopMesh.vertices,
      renderVertices: topHoopMesh.renderVertices,
      faces: topHoopMesh.faces,
      rgba: [0.84, 0.87, 0.91, 1],
      role: 'visual',
      contype: 0,
      conaffinity: 0,
    },
    // Chrome bottom backing ring (hollow ring so open bottom radiates freely)
    {
      name: `${prefix}_bottom_ring`,
      type: 'mesh',
      size: [1],
      pos: [0, 0, +(-halfH + 0.008).toFixed(4)],
      dynamic: true,
      vertices: botRingMesh.vertices,
      renderVertices: botRingMesh.renderVertices,
      faces: botRingMesh.faces,
      rgba: [0.80, 0.83, 0.88, 1],
      role: 'visual',
      contype: 0,
      conaffinity: 0,
    },
  ];

  for (let i = 0; i < anglesDeg.length; i++) {
    const rad = (anglesDeg[i] * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const rRodTop = rTop + 0.007;
    const rRodBot = rBot + 0.007;
    geoms.push(
      {
        name: `${prefix}_tension_rod_${i + 1}`,
        type: 'capsule',
        fromto: [
          +(rRodTop * cos).toFixed(4),
          +(rRodTop * sin).toFixed(4),
          +(halfH + 0.002).toFixed(4),
          +(rRodBot * cos).toFixed(4),
          +(rRodBot * sin).toFixed(4),
          +(-halfH + 0.012).toFixed(4),
        ],
        size: [0.0026],
        rgba: [0.82, 0.85, 0.90, 1],
        role: 'visual',
        contype: 0,
        conaffinity: 0,
      },
      {
        name: `${prefix}_lug_hook_${i + 1}`,
        type: 'box',
        size: [0.0055, 0.0055, 0.009],
        pos: [
          +((rRodBot + 0.001) * cos).toFixed(4),
          +((rRodBot + 0.001) * sin).toFixed(4),
          +(-halfH + 0.012).toFixed(4),
        ],
        rgba: [0.76, 0.79, 0.84, 1],
        role: 'visual',
        contype: 0,
        conaffinity: 0,
      },
    );
  }
  return geoms;
}

/**
 * Twin Coupled Afro-Cuban Bongo Drums (`bongo_drums`):
 * Showcases open-bottom tapered conical hardwood shells, natural calfskin membrane acoustics,
 * hand/finger open-tone vs high-velocity rim-edge slap articulation, and wooden-bridge
 * sympathetic coupling between Macho & Hembra:
 *   1. Left (`x = -0.118 m`): **Macho** (high drum, Ø170 mm top -> Ø135 mm open bottom,
 *      175 mm tall real hollow CSG hardwood shell, calfskin head tuned to F#4 ≈ 370 Hz).
 *   2. Right (`x = +0.118 m`): **Hembra** (low drum, Ø215 mm top -> Ø170 mm open bottom,
 *      175 mm tall real hollow CSG hardwood shell, calfskin head tuned to B3 ≈ 247 Hz,
 *      a classic perfect fifth below Macho).
 *   3. Center hardwood bridge block physically joining both shells on a clean tabletop cradle
 *      with open-bottom clearance so both conical air columns radiate freely.
 *   4. Three articulated hand/finger strikers on MuJoCo hinge joints playing a rhythmic
 *      Afro-Cuban *martillo* pattern (Macho open tone, Macho crisp rim slap, Hembra low open tone).
 */
export const bongoDrumsPreset: SceneGraph = (() => {
  const controllerScript = `// Authentic 1-bar (2.00 s, 120 BPM) Afro-Cuban "martillo" bongo groove:
//   Beat 1  (0.06 s) : Macho open finger tone
//   Beat 1& (0.31 s) : Macho soft open tone
//   Beat 2  (0.56 s) : Macho crisp high-velocity rim-edge SLAP (bright transient + pitch glide!)
//   Beat 2& (0.81 s) : Macho open finger tone
//   Beat 3  (1.06 s) : Macho open finger tone
//   Beat 3& (1.31 s) : Macho crisp high-velocity rim-edge SLAP!
//   Beat 4  (1.56 s) : Hembra deep resonant open hand tone (sympathetically excites Macho!)
//   Beat 4& (1.81 s) : Macho open pickup into Beat 1
const period = 2.00;
const tLoop = api.getTime() % period;

const machoOpenHits = [
  [0.06, -4.6],
  [0.31, -3.4],
  [0.81, -4.2],
  [1.06, -4.8],
  [1.81, -4.0],
];
for (let i = 0; i < machoOpenHits.length; i++) {
  const dt = tLoop - machoOpenHits[i][0];
  if (dt >= 0 && dt < 0.012) {
    api.applyJointForce('macho_open_hinge', machoOpenHits[i][1]);
  }
}

const machoSlapHits = [
  [0.56, -7.2],
  [1.31, -7.4],
];
for (let i = 0; i < machoSlapHits.length; i++) {
  const dt = tLoop - machoSlapHits[i][0];
  if (dt >= 0 && dt < 0.011) {
    api.applyJointForce('macho_slap_hinge', machoSlapHits[i][1]);
  }
}

const hembraOpenHits = [
  [1.56, -5.8],
];
for (let i = 0; i < hembraOpenHits.length; i++) {
  const dt = tLoop - hembraOpenHits[i][0];
  if (dt >= 0 && dt < 0.013) {
    api.applyJointForce('hembra_open_hinge', hembraOpenHits[i][1]);
  }
}
`;

  const shellHalfH = 0.0875; // 175 mm tall bongo shells
  const shellCenterZ = 0.105; // Bottom at z = 0.0175 m (17.5 mm open air clearance), top lip at z = 0.1925 m
  const headZ = 0.201; // 8.5 mm clear above shell top lip
  const drumY = 0.030;

  // 1. Macho (Small High Drum: Ø170 mm top -> Ø135 mm open bottom, hollow CSG hardwood shell)
  const machoX = -0.118;
  const machoOuterMesh = buildConicalFrustumMesh(0.085, 0.0675, shellHalfH, 28);
  const machoInnerMesh = buildConicalFrustumMesh(0.076, 0.0585, shellHalfH + 0.008, 28);

  const machoShell: SceneNode = {
    id: 'macho_shell',
    name: 'Macho Hardwood Shell (6.7")',
    type: 'body',
    pos: [machoX, drumY, shellCenterZ],
    deformMaterial: 'hardwood',
    density: 740,
    csgEnabled: true,
    collision: 'hull',
    joints: [],
    geoms: [
      {
        name: 'macho_shell_outer',
        type: 'mesh',
        size: [1],
        dynamic: true,
        vertices: machoOuterMesh.vertices,
        renderVertices: machoOuterMesh.renderVertices,
        faces: machoOuterMesh.faces,
        rgba: [0.64, 0.31, 0.14, 1],
      },
      {
        name: 'macho_shell_bore',
        type: 'mesh',
        size: [1],
        dynamic: true,
        vertices: machoInnerMesh.vertices,
        renderVertices: machoInnerMesh.renderVertices,
        faces: machoInnerMesh.faces,
        csg: 'difference',
        rgba: [0.35, 0.18, 0.09, 0.4],
      },
      ...buildBongoHardwareGeoms('macho', 0.085, 0.0675, shellHalfH, [45, 135, 225, 315]),
    ],
    children: [],
  };

  // 2. Hembra (Large Low Drum: Ø215 mm top -> Ø170 mm open bottom, hollow CSG hardwood shell)
  const hembraX = 0.118;
  const hembraOuterMesh = buildConicalFrustumMesh(0.1075, 0.085, shellHalfH, 28);
  const hembraInnerMesh = buildConicalFrustumMesh(0.0975, 0.075, shellHalfH + 0.008, 28);

  const hembraShell: SceneNode = {
    id: 'hembra_shell',
    name: 'Hembra Hardwood Shell (8.5")',
    type: 'body',
    pos: [hembraX, drumY, shellCenterZ],
    deformMaterial: 'hardwood',
    density: 740,
    csgEnabled: true,
    collision: 'hull',
    joints: [],
    geoms: [
      {
        name: 'hembra_shell_outer',
        type: 'mesh',
        size: [1],
        dynamic: true,
        vertices: hembraOuterMesh.vertices,
        renderVertices: hembraOuterMesh.renderVertices,
        faces: hembraOuterMesh.faces,
        rgba: [0.58, 0.27, 0.12, 1],
      },
      {
        name: 'hembra_shell_bore',
        type: 'mesh',
        size: [1],
        dynamic: true,
        vertices: hembraInnerMesh.vertices,
        renderVertices: hembraInnerMesh.renderVertices,
        faces: hembraInnerMesh.faces,
        csg: 'difference',
        rgba: [0.32, 0.16, 0.08, 0.4],
      },
      ...buildBongoHardwareGeoms('hembra', 0.1075, 0.085, shellHalfH, [45, 135, 225, 315]),
    ],
    children: [],
  };

  // 3. Tensioned Natural Calfskin Heads (Macho ~370 Hz F#4, Hembra ~247 Hz B3 -> classic fifth interval!)
  const rawMachoHead: SceneNode = {
    id: 'macho_head',
    name: 'Macho Calfskin Head (F#4)',
    type: 'body',
    pos: [machoX, drumY, headZ],
    deformMaterial: 'plastic',
    acousticMembrane: {
      material: 'calfskin',
      tensionNPerM: 2800,
      thicknessMm: 0.36,
      shape: 'circular',
      shellNodeId: 'macho_shell',
      coupledMembraneIds: ['hembra_head'],
      bridgeCoupling: 0.16,
      nonlinearGlide: 1.25,
      pitchGlideSemitones: 2.2,
      pitchGlideDecayMs: 52,
      rimshotSensitivity: 1.25,
    },
    joints: [
      {
        name: 'macho_head_pad',
        type: 'slide',
        axis: [0, 0, 1],
        stiffness: 4600,
        damping: 24,
        limited: true,
        range: [-0.005, 0.005],
        hardStop: true,
      },
    ],
    geoms: [
      {
        name: 'macho_calfskin_disk',
        type: 'cylinder',
        size: [0.083, 0.0012],
        density: 1180,
        solref: [0.004, 0.34],
        rgba: [0.90, 0.83, 0.68, 0.96],
      },
    ],
    children: [],
  };

  const rawHembraHead: SceneNode = {
    id: 'hembra_head',
    name: 'Hembra Calfskin Head (B3)',
    type: 'body',
    pos: [hembraX, drumY, headZ],
    deformMaterial: 'plastic',
    acousticMembrane: {
      material: 'calfskin',
      tensionNPerM: 1900,
      thicknessMm: 0.42,
      shape: 'circular',
      shellNodeId: 'hembra_shell',
      coupledMembraneIds: ['macho_head'],
      bridgeCoupling: 0.16,
      nonlinearGlide: 1.15,
      pitchGlideSemitones: 1.8,
      pitchGlideDecayMs: 62,
      rimshotSensitivity: 1.15,
    },
    joints: [
      {
        name: 'hembra_head_pad',
        type: 'slide',
        axis: [0, 0, 1],
        stiffness: 4400,
        damping: 24,
        limited: true,
        range: [-0.005, 0.005],
        hardStop: true,
      },
    ],
    geoms: [
      {
        name: 'hembra_calfskin_disk',
        type: 'cylinder',
        size: [0.105, 0.0014],
        density: 1180,
        solref: [0.004, 0.34],
        rgba: [0.87, 0.79, 0.63, 0.96],
      },
    ],
    children: [],
  };

  const machoHead = tuneMembraneToPitch(
    rawMachoHead,
    noteToHz('F#4') ?? 369.99,
    [machoShell, rawMachoHead],
  );
  const hembraHead = tuneMembraneToPitch(
    rawHembraHead,
    noteToHz('B3') ?? 246.94,
    [hembraShell, rawHembraHead],
  );

  // 4. Center Hardwood Bridge Block, Tabletop Stand & Front Hand-Striker Rail
  const bongoBridgeAndStand: SceneNode = {
    id: 'bongo_bridge_stand',
    name: 'Hardwood Bridge & Bongo Stand',
    type: 'body',
    pos: [0, 0, 0],
    deformMaterial: 'hardwood',
    script: controllerScript,
    joints: [],
    geoms: [
      // Center hardwood bridge block physically connecting Macho & Hembra shells
      {
        name: 'bongo_center_bridge',
        type: 'box',
        size: [0.036, 0.022, 0.036],
        pos: [-0.011, drumY, shellCenterZ + 0.006],
        rgba: [0.48, 0.23, 0.10, 1],
      },
      // Chrome carriage bolts clamping bridge block to both hardwood shells
      {
        name: 'bridge_bolt_upper',
        type: 'cylinder',
        fromto: [-0.048, drumY, shellCenterZ + 0.024, 0.026, drumY, shellCenterZ + 0.024],
        size: [0.0045],
        rgba: [0.82, 0.85, 0.90, 1],
        role: 'visual',
        contype: 0,
        conaffinity: 0,
      },
      {
        name: 'bridge_bolt_lower',
        type: 'cylinder',
        fromto: [-0.048, drumY, shellCenterZ - 0.012, 0.026, drumY, shellCenterZ - 0.012],
        size: [0.0045],
        rgba: [0.82, 0.85, 0.90, 1],
        role: 'visual',
        contype: 0,
        conaffinity: 0,
      },
      // Clean center pedestal supporting the bridge so both open-bottom shells float 17.5 mm above the table
      {
        name: 'stand_center_post',
        type: 'cylinder',
        fromto: [-0.011, drumY, 0.008, -0.011, drumY, shellCenterZ - 0.030],
        size: [0.011],
        rgba: [0.24, 0.26, 0.30, 1],
        contype: 0,
        conaffinity: 0,
      },
      {
        name: 'stand_base_plate',
        type: 'box',
        size: [0.245, 0.140, 0.006],
        pos: [0.0, -0.045, 0.006],
        rgba: [0.18, 0.20, 0.24, 1],
      },
      // Front striker hinge rail (`y = -0.175 m`, cleanly clear of both bongo shells)
      {
        name: 'striker_rail_bar',
        type: 'box',
        size: [0.220, 0.009, 0.009],
        pos: [0.0, -0.175, 0.215],
        rgba: [0.22, 0.24, 0.29, 1],
        contype: 0,
        conaffinity: 0,
      },
      {
        name: 'striker_rail_post_l',
        type: 'box',
        size: [0.010, 0.010, 0.108],
        pos: [-0.210, -0.175, 0.114],
        rgba: [0.20, 0.22, 0.27, 1],
        contype: 0,
        conaffinity: 0,
      },
      {
        name: 'striker_rail_post_r',
        type: 'box',
        size: [0.010, 0.010, 0.108],
        pos: [0.210, -0.175, 0.114],
        rgba: [0.20, 0.22, 0.27, 1],
        contype: 0,
        conaffinity: 0,
      },
    ],
    children: [],
  };

  // 5. Three Articulated Hand / Finger Strikers on MuJoCo Hinge Joints
  //    (All resting >= 18 mm clear above calfskin heads at t = 0)

  // 5a. Macho Open-Tone Finger Striker (strikes mid-radius r ≈ 0.46 R on Macho)
  const machoOpenHand: SceneNode = {
    id: 'macho_open_hand',
    name: 'Macho Open-Tone Finger Pad',
    type: 'body',
    pos: [machoX - 0.018, -0.175, 0.232],
    deformMaterial: 'rubber',
    joints: [
      {
        name: 'macho_open_hinge',
        type: 'hinge',
        axis: [1, 0, 0],
        pos: [0, 0, 0],
        stiffness: 1.85,
        springref: 0.04,
        damping: 0.068,
        limited: true,
        range: [-16, 42],
        hardStop: false,
      },
    ],
    geoms: [
      {
        name: 'macho_open_arm',
        type: 'capsule',
        fromto: [0, 0.014, 0, 0, 0.165, 0],
        size: [0.0038],
        density: 680,
        rgba: [0.76, 0.58, 0.42, 1],
        contype: 0,
        conaffinity: 0,
      },
      {
        name: 'macho_finger_pad',
        type: 'sphere',
        pos: [0, 0.171, -0.002], // Strikes Macho at y ≈ -0.004 m (r ≈ 0.038 m ≈ 0.46 R open-tone zone!)
        size: [0.0135],
        density: 1120,
        solref: [0.0065, 0.42],
        rgba: [0.86, 0.66, 0.50, 1],
      },
    ],
    children: [],
  };

  // 5b. Macho Rim-Edge Slap Fingertip Striker (strikes near rim r ≈ 0.78 R at high velocity)
  const machoSlapFinger: SceneNode = {
    id: 'macho_slap_finger',
    name: 'Macho Rim-Slap Fingertip',
    type: 'body',
    pos: [machoX + 0.032, -0.175, 0.232],
    deformMaterial: 'rubber',
    joints: [
      {
        name: 'macho_slap_hinge',
        type: 'hinge',
        axis: [1, 0, 0],
        pos: [0, 0, 0],
        stiffness: 2.25,
        springref: 0.05,
        damping: 0.064,
        limited: true,
        range: [-16, 44],
        hardStop: false,
      },
    ],
    geoms: [
      {
        name: 'macho_slap_arm',
        type: 'capsule',
        fromto: [0, 0.014, 0, 0, 0.142, 0],
        size: [0.0035],
        density: 680,
        rgba: [0.74, 0.54, 0.38, 1],
        contype: 0,
        conaffinity: 0,
      },
      {
        name: 'macho_slap_fingertip',
        type: 'sphere',
        pos: [0, 0.148, -0.002], // Strikes Macho at (dx=+0.032, dy=-0.057 -> r ≈ 0.065 m ≈ 0.78 R rim-slap zone!)
        size: [0.011],
        density: 1220,
        solref: [0.0042, 0.32],
        rgba: [0.82, 0.58, 0.42, 1],
      },
    ],
    children: [],
  };

  // 5c. Hembra Open-Tone Hand Striker (strikes mid-radius r ≈ 0.48 R on Hembra)
  const hembraOpenHand: SceneNode = {
    id: 'hembra_open_hand',
    name: 'Hembra Open-Tone Hand Pad',
    type: 'body',
    pos: [hembraX, -0.175, 0.234],
    deformMaterial: 'rubber',
    joints: [
      {
        name: 'hembra_open_hinge',
        type: 'hinge',
        axis: [1, 0, 0],
        pos: [0, 0, 0],
        stiffness: 1.75,
        springref: 0.04,
        damping: 0.072,
        limited: true,
        range: [-16, 42],
        hardStop: false,
      },
    ],
    geoms: [
      {
        name: 'hembra_open_arm',
        type: 'capsule',
        fromto: [0, 0.014, 0, 0, 0.149, 0],
        size: [0.0042],
        density: 680,
        rgba: [0.76, 0.58, 0.42, 1],
        contype: 0,
        conaffinity: 0,
      },
      {
        name: 'hembra_palm_pad',
        type: 'sphere',
        pos: [0, 0.155, -0.002], // Strikes Hembra at y ≈ -0.020 m (r ≈ 0.050 m ≈ 0.48 R open-tone zone!)
        size: [0.016],
        density: 1120,
        solref: [0.0070, 0.45],
        rgba: [0.86, 0.66, 0.50, 1],
      },
    ],
    children: [],
  };

  return {
    name: 'Afro-Cuban Bongo Drums',
    gravity: [0, 0, -9.81],
    nodes: [
      bongoBridgeAndStand,
      machoShell,
      hembraShell,
      machoHead,
      hembraHead,
      machoOpenHand,
      machoSlapFinger,
      hembraOpenHand,
    ],
  };
})();

import type { SceneGeom, SceneGraph, SceneNode } from '../types/scene';

/**
 * Builds a watertight, consistently outward-wound 2-manifold surface of revolution
 * around the body-local +Z axis from an ordered meridian profile `rings` (`[r, z]`, `r > 0`)
 * running from bottom-outer (`zBottomPole`) up the outer wall, over the rounded rim lip,
 * and down the inner cavity wall to `zTopPole`.
 */
function buildClosedRevolutionMesh(
  rings: readonly (readonly [number, number])[],
  zBottomPole: number,
  zTopPole: number,
  segs: number,
): { vertices: number[]; renderVertices: number[]; faces: number[] } {
  const renderVertices: number[] = [0, 0, zBottomPole];
  const nRings = rings.length;

  for (let k = 0; k < nRings; k++) {
    const [r, z] = rings[k];
    for (let i = 0; i < segs; i++) {
      const theta = (2 * Math.PI * i) / segs;
      renderVertices.push(r * Math.cos(theta), r * Math.sin(theta), z);
    }
  }
  const topPoleIdx = 1 + nRings * segs;
  renderVertices.push(0, 0, zTopPole);

  const vid = (k: number, i: number) => 1 + k * segs + (i % segs);
  const faces: number[] = [];

  // Bottom pole cap (-Z outward normal)
  for (let i = 0; i < segs; i++) {
    faces.push(0, vid(0, i + 1), vid(0, i));
  }

  // Meridian quad strips
  for (let k = 0; k < nRings - 1; k++) {
    for (let i = 0; i < segs; i++) {
      const a = vid(k, i);
      const b = vid(k, i + 1);
      const c = vid(k + 1, i + 1);
      const d = vid(k + 1, i);
      faces.push(a, b, c, a, c, d);
    }
  }

  // Inner-cavity center pole cap (+Z outward normal)
  for (let i = 0; i < segs; i++) {
    faces.push(vid(nRings - 1, i), vid(nRings - 1, i + 1), topPoleIdx);
  }

  // Three.js Y-up `vertices` via +90° X rotation: (x_zup, y_zup, z_zup) -> (x_zup, z_zup, -y_zup)
  const vertices: number[] = [];
  for (let m = 0; m < renderVertices.length; m += 3) {
    vertices.push(renderVertices[m], renderVertices[m + 2], -renderVertices[m + 1]);
  }
  return { vertices, renderVertices, faces };
}

/**
 * Builds a watertight, consistently outward-wound 2-manifold elliptical-section torus
 * centered at `(0, 0, zCenter)` around the +Z axis (`majorR > minorRad > 0`).
 */
function buildClosedTorusMesh(
  majorR: number,
  minorRad: number,
  minorZ: number,
  zCenter: number,
  uSegs: number,
  vSegs: number,
): { vertices: number[]; renderVertices: number[]; faces: number[] } {
  const renderVertices: number[] = [];
  for (let i = 0; i < uSegs; i++) {
    const theta = (2 * Math.PI * i) / uSegs;
    const ct = Math.cos(theta);
    const st = Math.sin(theta);
    for (let j = 0; j < vSegs; j++) {
      const phi = (2 * Math.PI * j) / vSegs;
      const r = majorR + minorRad * Math.cos(phi);
      const z = zCenter + minorZ * Math.sin(phi);
      renderVertices.push(r * ct, r * st, z);
    }
  }

  const vid = (i: number, j: number) => (i % uSegs) * vSegs + (j % vSegs);
  const faces: number[] = [];
  for (let i = 0; i < uSegs; i++) {
    for (let j = 0; j < vSegs; j++) {
      const a = vid(i, j);
      const b = vid(i + 1, j);
      const c = vid(i + 1, j + 1);
      const d = vid(i, j + 1);
      faces.push(a, b, c, a, c, d);
    }
  }

  const vertices: number[] = [];
  for (let m = 0; m < renderVertices.length; m += 3) {
    vertices.push(renderVertices[m], renderVertices[m + 2], -renderVertices[m + 1]);
  }
  return { vertices, renderVertices, faces };
}

/**
 * Generates the authentic silhouette of a frosted fused-quartz crystal singing bowl:
 * flat resting base, softly rounded heel, tall gently flaring straight cylindrical chalice
 * wall, smooth rounded rim lip, and deep hollow interior cavity.
 */
function buildFrostedQuartzBowlMesh(
  rRim: number,
  height: number,
  wallThick: number,
  floorThick: number,
  segs = 64,
): { vertices: number[]; renderVertices: number[]; faces: number[] } {
  const rBase = rRim * 0.77;
  const rLowerWall = rRim * 0.945;
  const rMidWall = rRim * 0.975;
  const lipR = wallThick * 0.5;
  const rInnerRim = rRim - wallThick;
  const rInnerMid = rMidWall - wallThick;
  const rInnerLower = rLowerWall - wallThick;
  const rInnerBase = rBase - wallThick * 1.1;

  const rings: [number, number][] = [
    // Flat outer base & smooth rounded quartz heel
    [rBase * 0.78, 0.0],
    [rBase, 0.0012],
    [rBase + (rLowerWall - rBase) * 0.42, height * 0.036],
    [rBase + (rLowerWall - rBase) * 0.80, height * 0.095],
    [rLowerWall, height * 0.175],
    // Tall, subtly flaring frosted-quartz cylindrical chalice wall
    [rLowerWall + (rMidWall - rLowerWall) * 0.5, height * 0.36],
    [rMidWall, height * 0.56],
    [rMidWall + (rRim - rMidWall) * 0.52, height * 0.76],
    [rRim - 0.0005, height * 0.91],
    [rRim, height - lipR * 1.25],
    // Softly rounded upper quartz rim lip
    [rRim - lipR * 0.28, height - lipR * 0.32],
    [rRim - lipR, height],
    [rInnerRim + lipR * 0.28, height - lipR * 0.32],
    [rInnerRim, height - lipR * 1.25],
    // Smooth hollow interior cavity descending to thick fused-quartz floor
    [rInnerRim - 0.0004, height * 0.90],
    [rInnerMid + (rInnerRim - rInnerMid) * 0.50, height * 0.75],
    [rInnerMid, height * 0.56],
    [rInnerLower + (rInnerMid - rInnerLower) * 0.5, height * 0.36],
    [rInnerLower, height * 0.185],
    [rInnerBase + (rInnerLower - rInnerBase) * 0.75, height * 0.105],
    [rInnerBase + (rInnerLower - rInnerBase) * 0.36, floorThick + height * 0.035],
    [rInnerBase, floorThick + 0.0014],
    [rInnerBase * 0.72, floorThick],
  ];

  return buildClosedRevolutionMesh(rings, 0.0, floorThick, segs);
}

/**
 * Builds a clean turned pale-maple plinth with a concealed shadow-line slot for the
 * under-plinth rotary turntable and a dished cradle for the white silicone O-ring.
 */
function buildMaplePlinthMesh(outerR: number, segs = 48) {
  const rSlot = outerR * 0.90;
  const rings: [number, number][] = [
    [outerR * 0.96, 0.0],
    [outerR, 0.0020],
    [outerR, 0.0055],
    [rSlot, 0.0075],
    [rSlot, 0.0110],
    [outerR * 0.985, 0.0135],
    [outerR * 0.985, 0.0165],
    [outerR * 0.93, 0.0200],
    [outerR * 0.80, 0.0200],
    [outerR * 0.66, 0.0145],
  ];
  return buildClosedRevolutionMesh(rings, 0.0, 0.0145, segs);
}

interface RubbedBowlConfig {
  idPrefix: string;
  label: string;
  pos: [number, number, number];
  rRim: number;
  height: number;
  wallThick: number;
  floorThick: number;
  rgba: [number, number, number, number];
  script?: string;
}

function buildRubbedCrystalBowlUnit(cfg: RubbedBowlConfig): {
  bowl: SceneNode;
  rig: SceneNode;
} {
  const { idPrefix, label, pos, rRim, height, wallThick, floorThick, rgba, script } = cfg;
  const zBowl = pos[2];
  const zRimWorld = zBowl + height;
  const zHub = 0.0092;

  const bowlMesh = buildFrostedQuartzBowlMesh(rRim, height, wallThick, floorThick, 64);
  const plinthR = rRim * 0.86;
  const plinthMesh = buildMaplePlinthMesh(plinthR, 48);
  const oRingR = rRim * 0.63;
  const siliconeORing = buildClosedTorusMesh(oRingR, 0.0145, 0.0125, 0.0255, 36, 18);

  const bowl: SceneNode = {
    id: `${idPrefix}_crystal_bowl`,
    name: `${label} Quartz Crystal Bowl`,
    type: 'body',
    pos,
    deformMaterial: 'glass',
    density: 2200,
    collision: 'hull',
    joints: [],
    geoms: [
      {
        name: `${idPrefix}_bowl_shell`,
        type: 'mesh',
        size: [1],
        dynamic: true,
        vertices: bowlMesh.vertices,
        renderVertices: bowlMesh.renderVertices,
        faces: bowlMesh.faces,
        density: 2200,
        friction: [0.34, 0.003, 0.0001],
        solref: [0.012, 1.35],
        solimp: [0.35, 0.98, 0.0035, 0.5, 2],
        rgba,
      },
    ],
    children: [],
  };

  // Suede striker wand leaning outward at 16° from the vertical quartz wall
  const S16 = Math.sin((16 * Math.PI) / 180);
  const C16 = Math.cos((16 * Math.PI) / 180);
  const alongWand = (s: number): [number, number, number] => [
    +(-s * S16).toFixed(5),
    0,
    +(s * C16).toFixed(5),
  ];

  // Wand suede capsule (radius 11 mm) starts 4.0 mm clear outside the quartz rim at q = 0
  const wandStartX = +(rRim + 0.0110 + 0.0040).toFixed(5);
  const wandZRelHub = +(zRimWorld - zHub - 0.0045).toFixed(5);
  const armOuterX = +(wandStartX + 0.016).toFixed(5);
  const railZ = +(wandZRelHub - 0.022).toFixed(5);

  const cradleArmGeoms: SceneGeom[] = [
    {
      name: `${idPrefix}_turntable_collar`,
      type: 'cylinder',
      size: [+(plinthR * 0.88).toFixed(4), 0.0016],
      pos: [0, 0, 0],
      rgba: [0.76, 0.66, 0.48, 1],
      contype: 0,
      conaffinity: 0,
    },
    {
      name: `${idPrefix}_cradle_lower_arm`,
      type: 'capsule',
      size: [0.0032, 0.01],
      fromto: [+(plinthR * 0.86).toFixed(4), 0, 0.0, armOuterX, 0, 0.016],
      rgba: [0.80, 0.71, 0.56, 1],
      contype: 0,
      conaffinity: 0,
    },
    {
      name: `${idPrefix}_cradle_riser`,
      type: 'capsule',
      size: [0.0030, 0.01],
      fromto: [armOuterX, 0, 0.016, armOuterX, 0, railZ],
      rgba: [0.80, 0.71, 0.56, 1],
      contype: 0,
      conaffinity: 0,
    },
    {
      name: `${idPrefix}_radial_guide_rail`,
      type: 'cylinder',
      size: [0.0025],
      fromto: [+(armOuterX + 0.004).toFixed(4), 0, railZ, +(wandStartX - 0.002).toFixed(4), 0, railZ],
      rgba: [0.84, 0.74, 0.46, 1],
      contype: 0,
      conaffinity: 0,
    },
  ];

  const rig: SceneNode = {
    id: `${idPrefix}_plinth_rig`,
    name: `${label} Plinth & Suede Wand Rig`,
    type: 'body',
    pos: [pos[0], pos[1], 0],
    deformMaterial: 'hardwood',
    ...(script ? { script } : {}),
    joints: [],
    geoms: [
      {
        name: `${idPrefix}_maple_plinth`,
        type: 'mesh',
        size: [1],
        dynamic: true,
        vertices: plinthMesh.vertices,
        renderVertices: plinthMesh.renderVertices,
        faces: plinthMesh.faces,
        rgba: [0.82, 0.73, 0.59, 1],
        contype: 0,
        conaffinity: 0,
      },
      {
        name: `${idPrefix}_silicone_oring`,
        type: 'mesh',
        size: [1],
        dynamic: true,
        vertices: siliconeORing.vertices,
        renderVertices: siliconeORing.renderVertices,
        faces: siliconeORing.faces,
        rgba: [0.95, 0.94, 0.92, 1],
        contype: 0,
        conaffinity: 0,
      },
    ],
    children: [
      {
        id: `${idPrefix}_orbit_hub`,
        name: `${label} Orbit Hub`,
        type: 'body',
        pos: [0, 0, zHub],
        deformMaterial: 'softMetal',
        joints: [
          {
            name: `${idPrefix}_orbit_hinge`,
            type: 'hinge',
            axis: [0, 0, 1],
            damping: 0.35,
          },
        ],
        geoms: cradleArmGeoms,
        children: [
          {
            id: `${idPrefix}_suede_wand`,
            name: `${label} Suede Crystal Wand`,
            type: 'body',
            pos: [wandStartX, 0, wandZRelHub],
            deformMaterial: 'hardwood',
            joints: [
              {
                name: `${idPrefix}_radial_press`,
                type: 'slide',
                axis: [-1, 0, 0],
                stiffness: 85,
                damping: 28,
                limited: true,
                range: [-0.004, 0.014],
              },
            ],
            geoms: [
              {
                name: `${idPrefix}_suede_sleeve`,
                type: 'capsule',
                size: [0.0110, 0.024],
                pos: [0, 0, 0],
                euler: [0, -16, 0],
                mass: 0.024,
                condim: 3,
                friction: [0.34, 0.003, 0.0001],
                solref: [0.012, 1.35],
                solimp: [0.35, 0.98, 0.0035, 0.5, 2],
                rgba: [0.93, 0.90, 0.84, 1],
              },
              {
                name: `${idPrefix}_slide_collar`,
                type: 'box',
                size: [0.0058, 0.0050, 0.0046],
                pos: alongWand(-0.023),
                role: 'visual',
                rgba: [0.84, 0.74, 0.46, 1],
                contype: 0,
                conaffinity: 0,
              },
              {
                name: `${idPrefix}_lower_ferrule`,
                type: 'cylinder',
                size: [0.0114, 0.0018],
                pos: alongWand(-0.024),
                euler: [0, -16, 0],
                role: 'visual',
                rgba: [0.86, 0.76, 0.48, 1],
                contype: 0,
                conaffinity: 0,
              },
              {
                name: `${idPrefix}_upper_ferrule`,
                type: 'cylinder',
                size: [0.0113, 0.0018],
                pos: alongWand(0.025),
                euler: [0, -16, 0],
                role: 'visual',
                rgba: [0.86, 0.76, 0.48, 1],
                contype: 0,
                conaffinity: 0,
              },
              {
                name: `${idPrefix}_maple_handle`,
                type: 'capsule',
                size: [0.0085, 0.036],
                pos: alongWand(0.062),
                euler: [0, -16, 0],
                role: 'visual',
                rgba: [0.80, 0.70, 0.54, 1],
                contype: 0,
                conaffinity: 0,
              },
              {
                name: `${idPrefix}_handle_pommel`,
                type: 'sphere',
                size: [0.0098],
                pos: alongWand(0.100),
                role: 'visual',
                rgba: [0.86, 0.76, 0.48, 1],
                contype: 0,
                conaffinity: 0,
              },
            ],
            children: [],
          },
        ],
      },
    ],
  };

  return { bowl, rig };
}

/**
 * Crystal Singing Bowls (`crystal_bowls`):
 * A meditative trio of frosted fused-quartz crystal singing bowls tuned to a pure,
 * luminous open-fifth triad (C4 261.63 Hz · G4 392.00 Hz · D5 587.33 Hz):
 *   1. Right (`x = -0.34 m`): Large 11.4" Pearl-White Quartz Bowl (C4, 261.63 Hz),
 *      rubbed occasionally by an orbiting ivory-suede crystal wand, then left to ring out.
 *   2. Left (`x = +0.34 m`): Medium 9.3" Rose-Quartz Blush Bowl (G4, 392.00 Hz),
 *      rubbed occasionally on a staggered meditative schedule that gently overlaps C4's tail.
 *   3. Front-Center (`x = 0.0 m`): Small 7.5" Aqua-Quartz Bowl (D5, 587.33 Hz),
 *      gently tapped occasionally by a soft silicone-ball pendulum mallet for sparkling bell-pure tones.
 */
export const crystalBowlsPreset: SceneGraph = (() => {
  const controllerScript = `// Meditative 24-second crystal bowl choreography:
//   - C4 & G4 quartz bowls are rubbed occasionally (never constantly), with smooth cosine
//     engagement/release and tangential pre-spin so each rub blooms cleanly and rings out for seconds.
//   - D5 quartz bowl is gently tapped occasionally (3 unhurried taps per 24 s cycle) by a soft
//     silicone-ball mallet that immediately retracts clear of the rim for unobstructed sustain.
const period = 24.0;
const t = api.getTime();
const tLoop = t % period;

function smooth01(x) {
  const c = x < 0 ? 0 : x > 1 ? 1 : x;
  return c * c * (3 - 2 * c);
}

// Evaluates a gentle occasional rub phrase [tStart, tEnd] with tangential lead/tail spin
function evalRubPhrase(tl, phrases) {
  let press = 0;
  let spin = 0;
  for (let i = 0; i < phrases.length; i++) {
    const t0 = phrases[i][0];
    const t1 = phrases[i][1];
    // Press envelope: 0.40 s ease-in after t0, 0.40 s ease-out before t1
    if (tl >= t0 && tl <= t1) {
      const envIn = smooth01((tl - t0) / 0.40);
      const envOut = smooth01((t1 - tl) / 0.40);
      const p = Math.min(envIn, envOut);
      if (p > press) press = p;
    }
    // Orbit spin leads contact by 0.30 s and coasts down 0.45 s after lift-off
    const s0 = t0 - 0.30;
    const s1 = t1 + 0.45;
    if (tl >= s0 && tl <= s1) {
      const sIn = smooth01((tl - s0) / 0.35);
      const sOut = smooth01((s1 - tl) / 0.45);
      const sp = Math.min(sIn, sOut);
      if (sp > spin) spin = sp;
    }
  }
  return { press, spin };
}

// 1. C4 Large Quartz Bowl (rubbed occasionally: 0.6..5.8 s and 13.5..18.0 s)
const c4 = evalRubPhrase(tLoop, [[0.6, 5.8], [13.5, 18.0]]);
const vOrbitC4 = api.getJointVelocity('c4_orbit_hinge');
const c4TargetOmega = 1.42 * c4.spin;
const c4OrbitTorque = Math.max(-0.8, Math.min(0.8, 0.35 * c4TargetOmega + 0.10 * c4.press + 0.16 * (c4TargetOmega - vOrbitC4)));
api.applyJointForce('c4_orbit_hinge', c4OrbitTorque);
api.applyJointForce('c4_radial_press', 2.45 * c4.press);

// 2. G4 Medium Quartz Bowl (rubbed occasionally, staggered: 5.2..10.6 s and 16.5..21.0 s)
const g4 = evalRubPhrase(tLoop, [[5.2, 10.6], [16.5, 21.0]]);
const vOrbitG4 = api.getJointVelocity('g4_orbit_hinge');
const g4TargetOmega = 1.58 * g4.spin;
const g4OrbitTorque = Math.max(-0.8, Math.min(0.8, 0.35 * g4TargetOmega + 0.08 * g4.press + 0.16 * (g4TargetOmega - vOrbitG4)));
api.applyJointForce('g4_orbit_hinge', g4OrbitTorque);
api.applyJointForce('g4_radial_press', 2.35 * g4.press);

// 3. D5 Small Quartz Bowl (tapped occasionally at 3.2 s, 11.4 s, and 19.6 s)
const tapTimes = [3.2, 11.4, 19.6];
let tapTorque = 0;
for (let i = 0; i < tapTimes.length; i++) {
  const dt = tLoop - tapTimes[i];
  if (dt >= 0 && dt < 0.090) {
    // Smooth inward swing to kiss the outer quartz rim at ~0.45 m/s
    tapTorque = -0.58;
    break;
  } else if (dt >= 0.090 && dt < 0.22) {
    // Clean retraction back to q = 0 (39 mm clear) with zero double-bounce
    tapTorque = 0.18;
    break;
  }
}
api.applyJointForce('d5_tap_hinge', tapTorque);
`;

  // 1. Large 11.4" Frosted Pearl-White Quartz Bowl — tuned by 3D wall thickness to C4 (261.63 Hz) [Rubbed occasionally]
  const c4Unit = buildRubbedCrystalBowlUnit({
    idPrefix: 'c4',
    label: 'C4 Pearl',
    pos: [-0.34, 0.05, 0.032],
    rRim: 0.145,
    height: 0.215,
    wallThick: 0.00477,
    floorThick: 0.0085,
    rgba: [0.95, 0.96, 0.99, 1],
    script: controllerScript,
  });

  // 2. Medium 9.3" Frosted Rose-Quartz Bowl — tuned by 3D wall thickness to G4 (392.00 Hz) [Rubbed occasionally]
  const g4Unit = buildRubbedCrystalBowlUnit({
    idPrefix: 'g4',
    label: 'G4 Rose',
    pos: [0.34, 0.05, 0.032],
    rRim: 0.118,
    height: 0.178,
    wallThick: 0.00477,
    floorThick: 0.0075,
    rgba: [0.97, 0.92, 0.94, 1],
  });

  // 3. Small 7.5" Frosted Aqua-Quartz Bowl — tuned by 3D wall thickness to D5 (587.33 Hz) [Tapped occasionally]
  const d5Rim = 0.095;
  const d5Height = 0.146;
  const d5Pos: [number, number, number] = [0.0, -0.14, 0.032];
  const d5BowlMesh = buildFrostedQuartzBowlMesh(d5Rim, d5Height, 0.004665, 0.0068, 64);
  const d5PlinthMesh = buildMaplePlinthMesh(d5Rim * 0.88, 48);
  const d5ORingMesh = buildClosedTorusMesh(d5Rim * 0.63, 0.0135, 0.0120, 0.0255, 36, 18);

  const d5Bowl: SceneNode = {
    id: 'd5_crystal_bowl',
    name: 'D5 Aqua Quartz Crystal Bowl',
    type: 'body',
    pos: d5Pos,
    deformMaterial: 'glass',
    density: 2200,
    collision: 'hull',
    joints: [],
    geoms: [
      {
        name: 'd5_bowl_shell',
        type: 'mesh',
        size: [1],
        dynamic: true,
        vertices: d5BowlMesh.vertices,
        renderVertices: d5BowlMesh.renderVertices,
        faces: d5BowlMesh.faces,
        density: 2200,
        friction: [0.30, 0.003, 0.0001],
        solref: [0.006, 0.24],
        solimp: [0.92, 0.995, 0.001, 0.5, 2],
        rgba: [0.91, 0.96, 0.98, 1],
      },
    ],
    children: [],
  };

  // Plinth + sleek pendulum silicone-ball tapper arm beside D5 bowl (starts 39 mm clear at q = 0!)
  const d5PlinthAndTapper: SceneNode = {
    id: 'd5_plinth_tapper_rig',
    name: 'D5 Plinth & Silicone Tapper Rig',
    type: 'body',
    pos: [d5Pos[0], d5Pos[1], 0],
    deformMaterial: 'hardwood',
    joints: [],
    geoms: [
      {
        name: 'd5_maple_plinth',
        type: 'mesh',
        size: [1],
        dynamic: true,
        vertices: d5PlinthMesh.vertices,
        renderVertices: d5PlinthMesh.renderVertices,
        faces: d5PlinthMesh.faces,
        rgba: [0.82, 0.73, 0.59, 1],
        contype: 0,
        conaffinity: 0,
      },
      {
        name: 'd5_silicone_oring',
        type: 'mesh',
        size: [1],
        dynamic: true,
        vertices: d5ORingMesh.vertices,
        renderVertices: d5ORingMesh.renderVertices,
        faces: d5ORingMesh.faces,
        rgba: [0.95, 0.94, 0.92, 1],
        contype: 0,
        conaffinity: 0,
      },
      // Low pale-maple outrigger bar and satin-brass pivot clevis supporting the tapper arm
      {
        name: 'd5_tapper_outrigger',
        type: 'box',
        size: [0.042, 0.012, 0.008],
        pos: [0.118, 0, 0.008],
        rgba: [0.80, 0.71, 0.56, 1],
        contype: 0,
        conaffinity: 0,
      },
      {
        name: 'd5_tapper_pedestal',
        type: 'cylinder',
        size: [0.014, 0.014],
        pos: [0.148, 0, 0.014],
        rgba: [0.80, 0.71, 0.56, 1],
        contype: 0,
        conaffinity: 0,
      },
      {
        name: 'd5_tapper_brass_clevis',
        type: 'cylinder',
        size: [0.0075, 0.008],
        pos: [0.148, 0, 0.032],
        euler: [90, 0, 0],
        rgba: [0.86, 0.76, 0.48, 1],
        contype: 0,
        conaffinity: 0,
      },
    ],
    children: [
      {
        id: 'd5_tap_mallet',
        name: 'D5 Soft Silicone Tapper Mallet',
        type: 'body',
        // Pivot at x = +0.148 m, z = 0.032 m -> at q = 0, 14 mm suede-wrapped maple head is 39 mm clear of D5 rim!
        pos: [0.148, 0, 0.032],
        deformMaterial: 'hardwood',
        joints: [
          {
            name: 'd5_tap_hinge',
            type: 'hinge',
            axis: [0, 1, 0],
            stiffness: 0.85,
            damping: 0.025,
            limited: true,
            range: [-22, 12],
          },
        ],
        geoms: [
          {
            name: 'd5_tap_silicone_head',
            type: 'sphere',
            size: [0.014],
            pos: [0, 0, 0.140],
            mass: 0.048,
            condim: 3,
            friction: [0.22, 0.002, 0.0001],
            solref: [0.008, 0.35],
            solimp: [0.90, 0.99, 0.001, 0.5, 2],
            rgba: [0.95, 0.93, 0.89, 1],
          },
          {
            name: 'd5_tap_maple_shaft',
            type: 'capsule',
            size: [0.0042, 0.064],
            pos: [0, 0, 0.068],
            role: 'visual',
            rgba: [0.80, 0.70, 0.54, 1],
            contype: 0,
            conaffinity: 0,
          },
          {
            name: 'd5_tap_brass_collar',
            type: 'cylinder',
            size: [0.0056, 0.003],
            pos: [0, 0, 0.124],
            role: 'visual',
            rgba: [0.86, 0.76, 0.48, 1],
            contype: 0,
            conaffinity: 0,
          },
        ],
        children: [],
      },
    ],
  };

  return {
    nodes: [
      c4Unit.rig,
      c4Unit.bowl,
      g4Unit.rig,
      g4Unit.bowl,
      d5PlinthAndTapper,
      d5Bowl,
    ],
  };
})();

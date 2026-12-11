import type { SceneGeom, SceneNode, SceneGraph } from '../types/scene';

/**
 * Studio Mark Tree / Bar Chimes Automaton (`mark_tree`):
 * Twenty-two linearly graduated solid 6061 aluminum-alloy chime rods (Ø9 mm,
 * 220 mm down to 92 mm; ~835 Hz – 4.78 kHz) suspended on braided cords from a
 * satin walnut crossbar inside a matte-steel concert frame.
 *
 * A brass-tipped walnut striker glides along an angled brushed-steel guide rail
 * parallel to the diagonal bottom contour of the chimes (striking every rod at
 * ~13–15% from its free bottom end, clear of the 22.4% nodal line), performing
 * alternating ascending and descending "starfall" glissandos while each chime
 * swings freely on a dual-axis gimbal suspension and gently tinkles its neighbors.
 */
export const markTreePreset: SceneGraph = (() => {
  const chimeCount = 22;
  const chimePitchX = 0.0155; // 15.5 mm center-to-center spacing (6.5 mm gap between Ø9 mm rods)
  const chimeRadius = 0.0045; // 9.0 mm diameter solid aluminum rod
  const maxLen = 0.220; // Longest chime (low shimmer ~835 Hz)
  const minLen = 0.092; // Shortest chime (high sparkle ~4780 Hz)
  const barBottomZ = 0.408; // Underside of the walnut mounting bar
  const barHalfH = 0.014; // 28 mm tall walnut bar (z = 0.408..0.436 m)
  const barCenterZ = +(barBottomZ + barHalfH).toFixed(4); // 0.422 m
  const cordLen = 0.018; // 18 mm braided suspension cord
  const chimeTopZ = +(barBottomZ - cordLen).toFixed(4); // 0.390 m (all rod tops aligned)

  const xFirst = -((chimeCount - 1) * chimePitchX) / 2; // -0.16275 m
  const xLast = +((chimeCount - 1) * chimePitchX) / 2; // +0.16275 m
  const postX = 0.205; // Twin stand uprights at x = ±0.205 m

  // Angled guide rail parallel to the diagonal bottom edge of the 22 chimes:
  // Strikes chime 0 (z_bot = 0.170 m, L = 0.220 m) at z = 0.1986 m (13.0% from bottom)
  // and chime 21 (z_bot = 0.298 m, L = 0.092 m) at z = 0.3118 m (15.0% from bottom).
  const hitZFirst = +(chimeTopZ - maxLen + 0.0286).toFixed(4); // 0.1986 m
  const hitZLast = +(chimeTopZ - minLen + 0.0138).toFixed(4); // 0.3118 m
  const slopeDzDx = (hitZLast - hitZFirst) / (xLast - xFirst); // ~0.34777
  const hitZMid = (hitZFirst + hitZLast) / 2; // 0.2552 m

  const normAxis = Math.hypot(1, slopeDzDx);
  const ax = +(1 / normAxis).toFixed(6); // 0.944512
  const az = +(slopeDzDx / normAxis).toFixed(6); // 0.328475

  const railY = -0.052;
  const railLeftZ = +(hitZMid - postX * slopeDzDx).toFixed(4); // 0.1839 m
  const railRightZ = +(hitZMid + postX * slopeDzDx).toFixed(4); // 0.3265 m

  // Striker carriage parks 8.6 mm clear outside the outermost chimes at q = 0 (left) and q = sweepTravel (right).
  const parkOffsetX = 0.1815;
  const startX = -parkOffsetX;
  const startZ = +(hitZMid - parkOffsetX * slopeDzDx).toFixed(4); // 0.1921 m
  const sweepTravel = +((2 * parkOffsetX) / ax).toFixed(4); // 0.3843 m

  const chimeX = (i: number): number => +(xFirst + i * chimePitchX).toFixed(5);
  const chimeLen = (i: number): number =>
    +(maxLen - (i / (chimeCount - 1)) * (maxLen - minLen)).toFixed(5);

  // Brass eyelets & walnut mounting holes along the underside of the top bar
  const barEyelets: SceneGeom[] = Array.from({ length: chimeCount }, (_, i) => ({
    name: `chime_eyelet_${i + 1}`,
    type: 'cylinder',
    size: [0.0022, 0.003],
    pos: [chimeX(i), 0, barBottomZ - 0.0015],
    rgba: [0.85, 0.70, 0.28, 1],
    contype: 0,
    conaffinity: 0,
  }));

  // Smooth periodic starfall glissando controller:
  //   0.18..1.38 s : ascending sweep (low → high)
  //   1.38..3.48 s : shimmer sustain pause on right
  //   3.48..4.78 s : descending sweep (high → low)
  //   4.78..6.80 s : shimmer sustain pause on left
  const controllerScript = `// Mark Tree automated starfall glissando (ascending & descending sweeps)
const travel = ${sweepTravel};
const az = ${az};
const period = 6.8;
const t = api.getTime() % period;

const smoothstep = (u) => {
  const c = u < 0 ? 0 : u > 1 ? 1 : u;
  return c * c * (3 - 2 * c);
};
const smoothstepDeriv = (u) => {
  if (u <= 0 || u >= 1) return 0;
  return 6 * u * (1 - u);
};

let qTarget = 0;
let vTarget = 0;
if (t < 0.18) {
  qTarget = 0;
  vTarget = 0;
} else if (t < 1.38) {
  const dur = 1.20;
  const u = (t - 0.18) / dur;
  qTarget = travel * smoothstep(u);
  vTarget = (travel / dur) * smoothstepDeriv(u);
} else if (t < 3.48) {
  qTarget = travel;
  vTarget = 0;
} else if (t < 4.78) {
  const dur = 1.30;
  const u = (t - 3.48) / dur;
  qTarget = travel * (1 - smoothstep(u));
  vTarget = -(travel / dur) * smoothstepDeriv(u);
} else {
  qTarget = 0;
  vTarget = 0;
}

const q = api.getJointPosition('mark_tree_sweep');
const v = api.getJointVelocity('mark_tree_sweep');
const gravComp = 0.0262 * 9.81 * az;
api.applyJointForce('mark_tree_sweep', gravComp + 34.0 * (qTarget - q) + 2.8 * (vTarget - v));
`;

  const frameNode: SceneNode = {
    id: 'mark_tree_stand',
    name: 'Mark Tree Stand & Walnut Bar',
    type: 'body',
    pos: [0, 0, 0],
    deformMaterial: 'hardwood',
    script: controllerScript,
    joints: [],
    geoms: [
      // Satin walnut horizontal chime mounting bar (with subtle brass end caps)
      {
        name: 'walnut_chime_bar',
        type: 'box',
        size: [0.214, 0.015, barHalfH],
        pos: [0, 0, barCenterZ],
        rgba: [0.42, 0.25, 0.14, 1],
      },
      {
        name: 'bar_cap_l',
        type: 'box',
        size: [0.004, 0.016, barHalfH + 0.001],
        pos: [-0.216, 0, barCenterZ],
        rgba: [0.85, 0.70, 0.28, 1],
        contype: 0,
        conaffinity: 0,
      },
      {
        name: 'bar_cap_r',
        type: 'box',
        size: [0.004, 0.016, barHalfH + 0.001],
        pos: [0.216, 0, barCenterZ],
        rgba: [0.85, 0.70, 0.28, 1],
        contype: 0,
        conaffinity: 0,
      },
      // Twin matte-steel concert stand uprights (well clear of outer chimes)
      {
        name: 'stand_post_l',
        type: 'cylinder',
        size: [0.008, 0.206],
        pos: [-postX, 0, 0.206],
        rgba: [0.22, 0.24, 0.28, 1],
      },
      {
        name: 'stand_post_r',
        type: 'cylinder',
        size: [0.008, 0.206],
        pos: [postX, 0, 0.206],
        rgba: [0.22, 0.24, 0.28, 1],
      },
      // Weighted concert base feet + rear stabilizer crossbar (clear behind hanging chimes)
      {
        name: 'stand_foot_l',
        type: 'box',
        size: [0.016, 0.088, 0.008],
        pos: [-postX, 0, 0.008],
        rgba: [0.16, 0.17, 0.20, 1],
      },
      {
        name: 'stand_foot_r',
        type: 'box',
        size: [0.016, 0.088, 0.008],
        pos: [postX, 0, 0.008],
        rgba: [0.16, 0.17, 0.20, 1],
      },
      {
        name: 'stand_rear_tie',
        type: 'box',
        size: [postX, 0.010, 0.008],
        pos: [0, 0.072, 0.008],
        rgba: [0.18, 0.20, 0.24, 1],
      },
      // Front standoff arms holding the angled brushed-steel striker guide rail
      {
        name: 'rail_arm_l',
        type: 'capsule',
        fromto: [-postX, 0, railLeftZ, -postX, railY, railLeftZ],
        size: [0.0045],
        rgba: [0.26, 0.28, 0.32, 1],
        contype: 0,
        conaffinity: 0,
      },
      {
        name: 'rail_arm_r',
        type: 'capsule',
        fromto: [postX, 0, railRightZ, postX, railY, railRightZ],
        size: [0.0045],
        rgba: [0.26, 0.28, 0.32, 1],
        contype: 0,
        conaffinity: 0,
      },
      {
        name: 'rail_collar_l',
        type: 'sphere',
        size: [0.0075],
        pos: [-postX, railY, railLeftZ],
        rgba: [0.85, 0.70, 0.28, 1],
        contype: 0,
        conaffinity: 0,
      },
      {
        name: 'rail_collar_r',
        type: 'sphere',
        size: [0.0075],
        pos: [postX, railY, railRightZ],
        rgba: [0.85, 0.70, 0.28, 1],
        contype: 0,
        conaffinity: 0,
      },
      // Angled brushed-steel sweeper guide rail
      {
        name: 'striker_guide_rail',
        type: 'capsule',
        fromto: [-postX, railY, railLeftZ, postX, railY, railRightZ],
        size: [0.0032],
        rgba: [0.76, 0.79, 0.84, 1],
        contype: 0,
        conaffinity: 0,
      },
      ...barEyelets,
    ],
    children: [],
  };

  // Brass-tipped walnut striker carriage riding on the angled guide rail
  // World y of striker sphere = railY (-0.052) + 0.045 = -0.007 m (3.0 mm overlap with chime front surface at y = -0.0045 m)
  const strikerNode: SceneNode = {
    id: 'mark_tree_striker',
    name: 'Brass Sweeper Striker',
    type: 'body',
    pos: [startX, railY, startZ],
    deformMaterial: 'softMetal',
    joints: [
      {
        name: 'mark_tree_sweep',
        type: 'slide',
        axis: [ax, 0, az],
        damping: 0.18,
        limited: true,
        range: [-0.008, +(sweepTravel + 0.008).toFixed(4)],
        hardStop: true,
      },
    ],
    geoms: [
      // Sliding anodized carriage collar (non-colliding guide bushing)
      {
        name: 'striker_carriage',
        type: 'box',
        size: [0.011, 0.009, 0.009],
        pos: [0, 0, 0],
        density: 2700,
        rgba: [0.22, 0.24, 0.28, 1],
        contype: 0,
        conaffinity: 0,
      },
      // Turned walnut striker shaft reaching toward the hanging chimes
      {
        name: 'striker_wand',
        type: 'capsule',
        fromto: [0, 0.004, 0, 0, 0.041, 0],
        size: [0.0032],
        density: 750,
        rgba: [0.46, 0.28, 0.16, 1],
        contype: 0,
        conaffinity: 0,
      },
      // Solid brass striker bead (world y = -0.0076 m -> 2.4 mm front-face overlap so contact normal kicks chimes cleanly backward +Y!)
      {
        name: 'striker_brass_tip',
        type: 'sphere',
        size: [0.0055],
        pos: [0, 0.0444, 0],
        density: 8500,
        solref: [0.0035, 0.18],
        friction: [0.08, 0.002, 0.0001],
        rgba: [0.92, 0.76, 0.28, 1],
      },
    ],
    children: [],
  };

  // 22 graduated solid 6061 aluminum-alloy hanging chime rods
  const chimeNodes: SceneNode[] = Array.from({ length: chimeCount }, (_, i) => {
    const idx = i + 1;
    const x = chimeX(i);
    const L = chimeLen(i);
    const halfLen = +(L / 2).toFixed(5);
    const rodCenterLocalZ = +(-(cordLen + halfLen)).toFixed(5);
    // Subtle silver brightness sheen from low (cool satin silver) to high (bright mirror silver)
    const sheen = i / (chimeCount - 1);

    return {
      id: `mark_chime_${idx}`,
      name: `Silver Chime #${idx} (${Math.round(L * 1000)} mm)`,
      type: 'body',
      pos: [x, 0, barBottomZ],
      deformMaterial: 'softMetal',
      joints: [
        {
          // Primary front-to-back swing when brushed by the striker (settles gracefully between sweeps)
          name: `chime_${idx}_swing_y`,
          type: 'hinge',
          axis: [1, 0, 0],
          stiffness: 0.0006,
          damping: 0.0016,
          limited: true,
          range: [-50, 50],
        },
        {
          // Secondary side-to-side swing (restrained along the bar like a real cord loop so chimes part cleanly in +Y without snowplowing)
          name: `chime_${idx}_swing_x`,
          type: 'hinge',
          axis: [0, 1, 0],
          stiffness: 0.010,
          damping: 0.0025,
          limited: true,
          range: [-3.2, 3.2],
        },
      ],
      geoms: [
        // Colliding & acoustically resonant solid aluminum chime cylinder
        {
          name: `chime_rod_${idx}`,
          type: 'cylinder',
          size: [chimeRadius, halfLen],
          pos: [0, 0, rodCenterLocalZ],
          density: 2700,
          solref: [0.0035, 0.18],
          friction: [0.12, 0.002, 0.0001],
          rgba: [
            +(0.84 + sheen * 0.09).toFixed(3),
            +(0.87 + sheen * 0.08).toFixed(3),
            +(0.92 + sheen * 0.06).toFixed(3),
            1,
          ],
        },
        // Visual braided cord connecting eyelet to top of chime rod (excluded from modal beam solver via role: 'visual')
        {
          name: `chime_cord_${idx}`,
          type: 'capsule',
          fromto: [0, 0, 0, 0, 0, -cordLen],
          size: [0.0009],
          role: 'visual',
          contype: 0,
          conaffinity: 0,
          rgba: [0.18, 0.17, 0.16, 1],
        },
      ],
      children: [],
    };
  });

  return {
    nodes: [frameNode, strikerNode, ...chimeNodes],
  };
})();

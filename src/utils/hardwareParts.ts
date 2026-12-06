// ---------------------------------------------------------------------------
// Bought hardware: bearings, cap screws, nuts and shafts
//
// The other half of utils/hardwareCuts.ts. A cut is the seat a part is given;
// this is the thing that goes in it, sized from the same table
// (utils/hardwareSizes.ts) so the two cannot disagree.
//
// Only hardware that changes what the simulation does is here. A bearing lets
// something turn — its inner race is a body of its own on a hinge. A screw
// holds two parts together — it welds the part it reaches into to the one it
// sits in. A nut and a shaft are what those two need beside them. A washer
// does nothing a solver can see, so it is an option on the screw: it adds to
// the stack under the head and nothing else.
//
// THREE THINGS WORTH KNOWING
//
// 1. A SEATED PART TAKES NO CONTACTS. Dropped into a cut, a part becomes a child
//    of the body it is in: rigid to it, and moved with it. Its geoms are then
//    taken out of the contact solver. A bearing pressed into a pocket overlaps
//    that pocket's walls by its fit, and the part around it collides as convex
//    pieces that need not follow a bore exactly — left in, the two would push
//    each other apart. What holds a seated part is the hierarchy, and what
//    moves it is its joint: that is the mechanism, not the contacts.
//
// 2. EVERY POSE IS IN THE COMPILED FRAME. A cut's `pos` is written in the frame
//    the body was authored in, but a body with holes is drawn and simulated from
//    a solid re-origined on its centre of mass; `csgFrameOffset` is the
//    difference. A child's pos is in the second frame, so a seat is worked out
//    in the first and moved by the offset — and re-worked whenever the offset
//    changes, which is every time the part around it is recompiled.
//
// 3. A FASTENING IS A WELD ON THE OTHER BODY. A screw finds the next hole along
//    its line in some other body, and that body is welded to the one the screw
//    sits in (SceneNode.weldTargetId). The screw records it, so taking the
//    screw out takes the weld with it — but only a weld the screw made.
// ---------------------------------------------------------------------------

import * as THREE from 'three';
import type { CorePartKind, HardwareCutKind, HardwarePart, HardwarePartKind, SceneGeom, SceneGraph, SceneNode } from '../types/scene';
import { csgFrameOffset, csgSourceGeoms, fromtoFrame, geomMatrixOf, sourcePositiveBounds, surfaceUnder } from './csg';
import { hardwareSpecOf } from './hardwareCuts';
import { getNodeWorldTransform } from './laserCutExporter';
import {
  BEARINGS, BOLTS, BUTT_HINGES, CAP_SCREW_HEADS, CLEARANCE_HOLES, HANDLES, HASP_LATCHES, HEX_NUTS, INSERTS, MAGNETS, O_RINGS,
  SCREW_LENGTHS, SEAL_CORDS, SHAFTS, WASHERS, WOOD_SCREW_LENGTHS, WOOD_SCREWS, screwLengthAtLeast, screwLengthAtMost,
} from './hardwareSizes';
import { loopLengthMm, rimCentreline } from './sealGrooves';
import { metricThread } from './metricThreads';
import {
  ANTIQUE_BRASS, BLACK_OXIDE, BRASS, BRASS_COLOR, BRIGHT, DARK_BRONZE, NITRILE, RUBBER, SHIELD, STEEL,
  boxGeom, circleLoop, cylinderGeom, frustumGeom, hexRadius, mm, ringGeom, sweepMesh, visual,
  type HardwarePartInfo,
} from './hardwareGeometry';
import { isBoughtIn } from './boughtIn';
import { LINEAR_PARTS } from './linearParts';
import { MOTION_PARTS } from './motionParts';
import { EXTRUSION_PARTS } from './extrusionParts';

/** Woodworking & cabinetry hardware kinds built in this module. */
export type WoodworkingPartKind = 'butt_hinge' | 'hasp_latch' | 'handle' | 'wood_screw';
export type AllHardwarePartKind = HardwarePartKind | WoodworkingPartKind;
export type HardwarePartSpec = Omit<HardwarePart, 'kind'> & { kind: AllHardwarePartKind };

const ROT_Z_TO_X: [number, number, number, number] = [0.7071068, 0, 0.7071068, 0];

function buildButtHinge(node: SceneNode, p: HardwarePart, id: string) {
  const [H, openW, thick, pinDia] = BUTT_HINGES[p.size] ?? BUTT_HINGES['75mm'];
  const pinR = pinDia / 2;
  const leafSpan = Math.max(4, openW / 2 - pinR * 0.6);
  const leafCx = pinR * 0.6 + leafSpan / 2;
  const segH = H / 5;
  const holeZ = H * 0.3;
  const holeX = pinR + leafSpan * 0.52;

  // Parent body: fixed leaf (-X), 3 outer knuckles, and central hinge pin along +Z.
  node.geoms = [
    boxGeom(`${id}_leaf_a`, [mm(leafSpan / 2), mm(thick / 2), mm(H / 2)], [mm(-leafCx), 0, 0], BRASS_COLOR, BRASS),
    cylinderGeom(`${id}_pin`, mm(pinR * 0.65), mm(H + 2), 0, BRIGHT),
    cylinderGeom(`${id}_knuckle_0`, mm(pinR), mm(segH * 0.96), mm(-2 * segH), BRASS_COLOR),
    cylinderGeom(`${id}_knuckle_2`, mm(pinR), mm(segH * 0.96), 0, BRASS_COLOR),
    cylinderGeom(`${id}_knuckle_4`, mm(pinR), mm(segH * 0.96), mm(2 * segH), BRASS_COLOR),
    visual(boxGeom(`${id}_hole_a1`, [mm(1.8), mm(thick * 0.55), mm(1.8)], [mm(-holeX), 0, mm(holeZ)], DARK_BRONZE)),
    visual(boxGeom(`${id}_hole_a2`, [mm(1.8), mm(thick * 0.55), mm(1.8)], [mm(-holeX), 0, mm(-holeZ)], DARK_BRONZE)),
  ];

  // Moving leaf (+X) swinging on the central knuckle pin along +Z.
  node.children = [{
    id: `${id}_leaf_b`,
    name: `${p.size} butt hinge moving leaf`,
    type: 'body',
    pos: [0, 0, 0],
    geoms: [
      boxGeom(`${id}_leaf_b_plate`, [mm(leafSpan / 2), mm(thick / 2), mm(H / 2)], [mm(leafCx), 0, 0], BRASS_COLOR, BRASS),
      cylinderGeom(`${id}_knuckle_1`, mm(pinR), mm(segH * 0.96), mm(-segH), BRASS_COLOR),
      cylinderGeom(`${id}_knuckle_3`, mm(pinR), mm(segH * 0.96), mm(segH), BRASS_COLOR),
      visual(boxGeom(`${id}_hole_b1`, [mm(1.8), mm(thick * 0.55), mm(1.8)], [mm(holeX), 0, mm(holeZ)], DARK_BRONZE)),
      visual(boxGeom(`${id}_hole_b2`, [mm(1.8), mm(thick * 0.55), mm(1.8)], [mm(holeX), 0, mm(-holeZ)], DARK_BRONZE)),
    ],
    joints: [{
      name: `${id}_hinge`, type: 'hinge', axis: [0, 0, 1], pos: [0, 0, 0],
      limited: true, range: [-90, 180], damping: 0.005,
    }],
    children: [],
    hardwarePart: { ...p, piece: 'inner' },
  }];
}

function buildHaspLatch(node: SceneNode, p: HardwarePart, id: string) {
  const [strapLen, W, T, stapleProj] = HASP_LATCHES[p.size] ?? HASP_LATCHES['75mm'];
  const plateH = W * 0.85;
  const wire = Math.max(2.5, T * 1.4);
  const loopW = W * 0.36;
  const railW = (W - loopW - 3) / 2;
  const strapZ = strapLen + plateH * 0.25;
  const slotTop = -(strapLen - plateH * 0.35);
  const slotBot = -(strapLen + plateH * 0.15);

  // Parent body: upper hinge mount plate (+Z), lower lock plate (-Z), and staple U-loop (+Y).
  node.geoms = [
    boxGeom(`${id}_mount_plate`, [mm(W / 2), mm(T / 2), mm(plateH / 2)], [0, mm(T / 2), mm(plateH / 2)], ANTIQUE_BRASS, BRASS),
    cylinderGeom(`${id}_knuckle`, mm(T * 1.2), mm(W * 0.85), 0, ANTIQUE_BRASS, { pos: [0, mm(T), 0], quat: [...ROT_Z_TO_X] }),
    boxGeom(`${id}_lock_plate`, [mm(W / 2), mm(T / 2), mm(plateH / 2)], [0, mm(T / 2), mm(-strapLen)], ANTIQUE_BRASS, BRASS),
    // Staple U-loop protruding +Y from the lock plate
    boxGeom(`${id}_staple_l`, [mm(wire / 2), mm(stapleProj / 2), mm(wire / 2)], [mm(-loopW / 2), mm(T + stapleProj / 2), mm(-strapLen)], ANTIQUE_BRASS, BRASS),
    boxGeom(`${id}_staple_r`, [mm(wire / 2), mm(stapleProj / 2), mm(wire / 2)], [mm(loopW / 2), mm(T + stapleProj / 2), mm(-strapLen)], ANTIQUE_BRASS, BRASS),
    boxGeom(`${id}_staple_bar`, [mm((loopW + wire) / 2), mm(wire / 2), mm(wire / 2)], [0, mm(T + stapleProj), mm(-strapLen)], ANTIQUE_BRASS, BRASS),
  ];

  // Swinging drop strap hanging down -Z over the staple loop.
  const upperLen = Math.max(4, Math.abs(slotTop));
  const slotLen = Math.max(6, Math.abs(slotBot - slotTop));
  const tipLen = Math.max(4, strapZ - Math.abs(slotBot));
  const strapY = T * 1.65;
  node.children = [{
    id: `${id}_strap`,
    name: `${p.size} hasp latch drop strap`,
    type: 'body',
    pos: [0, 0, 0],
    geoms: [
      boxGeom(`${id}_strap_upper`, [mm(W / 2), mm(T / 2), mm(upperLen / 2)], [0, mm(strapY), mm(-upperLen / 2)], ANTIQUE_BRASS, BRASS),
      boxGeom(`${id}_strap_rail_l`, [mm(railW / 2), mm(T / 2), mm(slotLen / 2)], [mm(-(W / 2 - railW / 2)), mm(strapY), mm((slotTop + slotBot) / 2)], ANTIQUE_BRASS, BRASS),
      boxGeom(`${id}_strap_rail_r`, [mm(railW / 2), mm(T / 2), mm(slotLen / 2)], [mm(W / 2 - railW / 2), mm(strapY), mm((slotTop + slotBot) / 2)], ANTIQUE_BRASS, BRASS),
      boxGeom(`${id}_strap_tip`, [mm(W / 2), mm(T / 2), mm(tipLen / 2)], [0, mm(strapY), mm(slotBot - tipLen / 2)], ANTIQUE_BRASS, BRASS),
    ],
    joints: [{
      name: `${id}_swing`, type: 'hinge', axis: [1, 0, 0], pos: [0, mm(T), 0],
      limited: true, range: [0, 153], damping: 0.005,
    }],
    children: [],
    hardwarePart: { ...p, piece: 'inner' },
  }];
}

function buildHandle(node: SceneNode, p: HardwarePart, id: string) {
  const [cc, proj, barDia, baseDia] = HANDLES[p.size] ?? HANDLES['128mm'];
  const baseH = 3;
  const postH = Math.max(6, proj - barDia / 2 - baseH);
  const gripZ = proj - barDia / 2;
  const gripLen = cc + barDia * 1.2;

  // Origin on mounting face z = 0, handle standing proud along +Z, grip along X.
  node.geoms = [
    cylinderGeom(`${id}_base_l`, mm(baseDia / 2), mm(baseH), mm(baseH / 2), ANTIQUE_BRASS, { pos: [mm(-cc / 2), 0, mm(baseH / 2)] }),
    cylinderGeom(`${id}_base_r`, mm(baseDia / 2), mm(baseH), mm(baseH / 2), ANTIQUE_BRASS, { pos: [mm(cc / 2), 0, mm(baseH / 2)] }),
    cylinderGeom(`${id}_post_l`, mm(barDia * 0.42), mm(postH), mm(baseH + postH / 2), ANTIQUE_BRASS, { pos: [mm(-cc / 2), 0, mm(baseH + postH / 2)] }),
    cylinderGeom(`${id}_post_r`, mm(barDia * 0.42), mm(postH), mm(baseH + postH / 2), ANTIQUE_BRASS, { pos: [mm(cc / 2), 0, mm(baseH + postH / 2)] }),
    cylinderGeom(`${id}_grip`, mm(barDia / 2), mm(gripLen), mm(gripZ), ANTIQUE_BRASS, { pos: [0, 0, mm(gripZ)], quat: [...ROT_Z_TO_X] }),
  ];
}

function buildWoodScrew(node: SceneNode, p: HardwarePart, id: string) {
  const [shankD, headD, headH] = WOOD_SCREWS[p.size] ?? WOOD_SCREWS['#8'];
  const L = p.lengthMm ?? 30;
  const tipH = Math.min(shankD * 1.4, Math.max(2, (L - headH) * 0.25));
  const shankLen = Math.max(2, L - headH - tipH);
  const slotLen = headD * 0.58;
  const slotW = Math.max(0.7, headD * 0.12);

  // Origin at top flat face of countersunk head (z = 0); head & shank run down -Z.
  node.geoms = [
    frustumGeom(`${id}_head`, mm(shankD / 2), mm(headD / 2), mm(headH), mm(-headH / 2), BRASS_COLOR, STEEL),
    cylinderGeom(`${id}_shank`, mm(shankD / 2), mm(shankLen), mm(-(headH + shankLen / 2)), BRASS_COLOR),
    frustumGeom(`${id}_tip`, mm(0.15), mm(shankD / 2), mm(tipH), mm(-(headH + shankLen + tipH / 2)), BRASS_COLOR, STEEL),
    // Phillips cross recess on top of flat head (visual only)
    visual(boxGeom(`${id}_drive_x`, [mm(slotLen / 2), mm(slotW / 2), mm(0.08)], [0, 0, mm(0.04)], DARK_BRONZE)),
    visual(boxGeom(`${id}_drive_y`, [mm(slotW / 2), mm(slotLen / 2), mm(0.08)], [0, 0, mm(0.04)], DARK_BRONZE)),
  ];
}

const WOODWORKING_PARTS: Record<WoodworkingPartKind, HardwarePartInfo> = {
  butt_hinge: {
    label: 'Butt hinge',
    sizes: Object.keys(BUTT_HINGES),
    defaultSize: '75mm',
    hint: 'A two-leaf brass butt hinge with central knuckle pin for chest lids and cabinet doors.',
    name: (p) => `${p.size} butt hinge`,
    build: buildButtHinge,
  },
  hasp_latch: {
    label: 'Hasp latch',
    sizes: Object.keys(HASP_LATCHES),
    defaultSize: '75mm',
    hint: 'An antique brass hasp and staple latch with a swinging drop strap for chests and trunks.',
    name: (p) => `${p.size} hasp latch`,
    build: buildHaspLatch,
  },
  handle: {
    label: 'Handle',
    sizes: Object.keys(HANDLES),
    defaultSize: '128mm',
    hint: 'A chest carrying handle or cabinet drawer pull.',
    name: (p) => `${p.size} handle`,
    build: buildHandle,
  },
  wood_screw: {
    label: 'Wood screw',
    sizes: Object.keys(WOOD_SCREWS),
    defaultSize: '#8',
    lengths: WOOD_SCREW_LENGTHS,
    defaultLengthMm: 30,
    hint: 'A flat-head countersunk wood screw (#6/#8/#10/#12 or M4/M5) for timber joinery and cabinetry.',
    name: (p) => `${p.size}×${p.lengthMm} wood screw`,
    build: buildWoodScrew,
  },
};


const SHAFT_LENGTHS = [10, 16, 20, 25, 30, 40, 50, 60, 80, 100, 120, 150, 200, 250, 300] as const;

const CORE_PARTS: Record<CorePartKind, HardwarePartInfo> = {
  bearing: {
    label: 'Bearing', sizes: Object.keys(BEARINGS), defaultSize: '608',
    hint: 'A ball bearing. Its inner race turns on a hinge, so whatever is fixed to it spins.',
  },
  screw: {
    label: 'Cap screw', sizes: BOLTS, defaultSize: 'M3', lengths: SCREW_LENGTHS, defaultLengthMm: 12,
    hint: 'A socket head cap screw. Seated in a hole, it holds the part it reaches into to the one it sits in.',
  },
  nut: {
    label: 'Nut', sizes: BOLTS, defaultSize: 'M3',
    hint: 'A hex nut, for a nut trap or the end of a screw.',
  },
  shaft: {
    label: 'Shaft', sizes: SHAFTS, defaultSize: '8', lengths: SHAFT_LENGTHS, defaultLengthMm: 50,
    hint: 'A ground steel shaft or dowel pin, for a bearing to carry or a hole to locate on.',
  },
  oring: {
    label: 'O-ring', sizes: [...Object.keys(O_RINGS), ...SEAL_CORDS], defaultSize: '20×2',
    hint: 'A nitrile O-ring, or O-ring cord cut to length, lying in the groove it seals.',
  },
  insert: {
    label: 'Heat-set insert', sizes: Object.keys(INSERTS), defaultSize: 'M3',
    hint: 'A knurled brass heat-set threaded insert for 3D-printed bosses and holes.',
  },
  washer: {
    label: 'Washer', sizes: BOLTS, defaultSize: 'M3',
    hint: 'An ISO 7089 plain steel washer.',
  },
  magnet: {
    label: 'Magnet', sizes: Object.keys(MAGNETS), defaultSize: '8×3',
    hint: 'A nickel-plated N42 neodymium disc magnet with simulated dipole attraction and repulsion.',
  },
};

/** Every kind of bought part: the core ones here, then each family's from its own module. */
export const HARDWARE_PARTS: Record<AllHardwarePartKind, HardwarePartInfo> = {
  ...CORE_PARTS,
  ...LINEAR_PARTS,
  ...MOTION_PARTS,
  ...EXTRUSION_PARTS,
  ...WOODWORKING_PARTS,
};

/** An O-ring's cord diameter, mm: a stocked ring's, or the cord's own. */
export function cordOf(size: string): number {
  return O_RINGS[size]?.[1] ?? Number(size);
}

/** Seats that are not a cut: through a bearing's bore, joining a frame, riding a rail. */
export const NO_CUT_SEATS: readonly string[] = ['bore', 'frame', 'rail'];

/** The parts that go in each kind of hardware cut, the one it is made for first. */
export const PARTS_FOR_CUT: Record<HardwareCutKind, HardwarePartKind[]> = {
  bearing: ['bearing'],
  counterbore: ['screw', 'washer'],
  nut_trap: ['nut'],
  nut_slot: ['nut'],
  insert: ['screw', 'insert'],
  insert_boss: ['screw', 'insert'],
  oring: ['oring'],
  seal_cord: ['oring'],
  rail_seat: ['mgn_rail'],
  rod_clamp: ['linear_rod'],
  // A housing takes the bushing of a rod already on its line: see rideOnRod.
  lm_housing: [],
  // Printed, not bought: nothing goes in them.
  snap_hook: [],
  snap_catch: [],
  magnet_pocket: ['magnet'],
  standoff: ['screw', 'insert'],
  threaded_hole: ['screw'],
};

export { isBoughtIn };
export { ringMesh, sweepMesh } from './hardwareGeometry';
export type { HardwarePartInfo } from './hardwareGeometry';

const sizeOf = (kind: AllHardwarePartKind, size: string) => {
  const info = HARDWARE_PARTS[kind];
  return info.sizes.includes(size) ? size : info.defaultSize;
};

/** The spec with its size and length made valid, defaults filled in. */
export function normalizePart(spec: HardwarePartSpec): HardwarePart {
  const info = HARDWARE_PARTS[spec.kind];
  const out = { ...spec, size: sizeOf(spec.kind, spec.size) } as HardwarePart;
  if (info.defaultLengthMm !== undefined) {
    const l = spec.lengthMm && spec.lengthMm > 0 ? spec.lengthMm : info.defaultLengthMm;
    out.lengthMm = +l.toFixed(3);
  } else {
    delete out.lengthMm;
  }
  if (spec.kind !== 'screw' || !spec.washer) delete out.washer;
  if (spec.kind !== 'magnet') delete out.polarity;
  // Cord is cut to the groove it goes in, so its length is the groove's.
  if (spec.kind === 'oring' && spec.path) out.lengthMm = Math.round(loopLengthMm(spec.path));
  return out;
}

/** What the hierarchy calls it: "608 bearing", "M3×12 cap screw". */
export function hardwarePartName(spec: HardwarePartSpec): string {
  const p = normalizePart(spec);
  switch (p.kind) {
    case 'bearing': return `${p.size} bearing`;
    case 'screw': return `${p.size}×${p.lengthMm} cap screw${p.washer ? ' + washer' : ''}`;
    case 'nut': return `${p.size} nut`;
    case 'shaft': return `Ø${p.size}×${p.lengthMm} shaft`;
    case 'oring': return O_RINGS[p.size] ? `${p.size} O-ring` : `Ø${p.size} cord, ${p.lengthMm ?? 0} mm`;
    case 'insert': return `${p.size} heat-set insert`;
    case 'washer': return `${p.size} washer`;
    case 'magnet': return `${p.size} magnet`;
    default: return HARDWARE_PARTS[p.kind].name?.(p) ?? HARDWARE_PARTS[p.kind].label;
  }
}

/**
 * One bought part, as a body standing on its own: free to fall, colliding
 * like anything else. Seating it in a cut is a separate step (`seatPart`).
 *
 * Its own +Z is its axis. A bearing, a nut and a shaft are centred on their
 * origin; a screw's origin is where it bears — under its head, or under its
 * washer — with the shank down -Z, because that is the point a seat is.
 */
export function hardwarePartNode(spec: HardwarePartSpec, id: string): SceneNode {
  const p = normalizePart(spec);
  const node: SceneNode = {
    id, name: hardwarePartName(p), type: 'body', pos: [0, 0, 0],
    geoms: [], joints: [{ name: `${id}_free`, type: 'free' }], children: [],
    hardwarePart: p,
  };
  switch (p.kind) {
    case 'bearing': {
      const [od, bore, width] = BEARINGS[p.size];
      const race = ((od - bore) / 2) * 0.3;
      const W = mm(width);
      node.geoms = [
        ringGeom(`${id}_outer`, mm(od / 2), mm(od / 2 - race), W, 0, BRIGHT),
        // The shields are part of the outer race, as on the real thing: they
        // stay still while the inner race turns inside them.
        visual(ringGeom(`${id}_shield`, mm(od / 2 - race), mm(bore / 2 + race), W * 0.9, 0, SHIELD)),
      ];
      node.children = [{
        id: `${id}_inner`, name: `${hardwarePartName(p)} inner race`, type: 'body', pos: [0, 0, 0],
        geoms: [ringGeom(`${id}_inner_race`, mm(bore / 2 + race), mm(bore / 2), W, 0, BRIGHT)],
        // About a shielded skate bearing's drag: an inner race weighs grams,
        // so anything like a printed hinge's damping would stop it dead.
        joints: [{ name: `${id}_spin`, type: 'hinge', axis: [0, 0, 1], pos: [0, 0, 0], damping: 1e-7 }],
        children: [],
        hardwarePart: { ...p, piece: 'inner' },
      }];
      break;
    }
    case 'screw': {
      const thread = metricThread(p.size);
      const d = thread ? thread[1] : 3;
      const [headD, headH, key] = CAP_SCREW_HEADS[p.size];
      const under = p.washer ? WASHERS[p.size][2] : 0;
      const L = p.lengthMm!;
      node.geoms = [
        ...(p.washer ? [ringGeom(`${id}_washer`, mm(WASHERS[p.size][1] / 2), mm(WASHERS[p.size][0] / 2), mm(under), mm(under / 2), BRIGHT)] : []),
        cylinderGeom(`${id}_head`, mm(headD / 2), mm(headH), mm(under + headH / 2), BLACK_OXIDE),
        // The socket, drawn: only a hex key needs to know its shape.
        visual(cylinderGeom(`${id}_socket`, mm(key / 2), mm(0.1), mm(under + headH), [0.05, 0.05, 0.06, 1])),
        cylinderGeom(`${id}_shank`, mm(d / 2), mm(L), mm(-L / 2), BLACK_OXIDE),
      ];
      break;
    }
    case 'nut': {
      const [flats, height] = HEX_NUTS[p.size];
      const thread = metricThread(p.size);
      // Drawn to the thread's minor diameter, which is where its metal stops.
      const minor = thread ? thread[1] - 1.0825 * thread[2] : flats / 2;
      node.geoms = [ringGeom(`${id}_nut`, mm(flats / Math.sqrt(3)), mm(minor / 2), mm(height), 0, BRIGHT, {}, hexRadius(mm(flats)), 12)];
      // A hexagon's area, not the circle round its corners, is what it weighs.
      const area = (Math.sqrt(3) / 2) * mm(flats) ** 2 - Math.PI * mm(minor / 2) ** 2;
      node.geoms[0].mass = +(area * mm(height) * STEEL).toFixed(7);
      break;
    }
    case 'shaft': {
      const d = Number(p.size);
      node.geoms = [cylinderGeom(`${id}_shaft`, mm(d / 2), mm(p.lengthMm!), 0, BRIGHT)];
      break;
    }
    case 'oring': {
      const cord = cordOf(p.size);
      // Unseated, a stocked ring lies as it comes out of the bag; seated, along its groove.
      const loop = p.path ?? circleLoop(mm(((O_RINGS[p.size]?.[0] ?? 20) + cord) / 2));
      const shape = sweepMesh(loop, mm(cord / 2));
      const volume = Math.PI * mm(cord / 2) ** 2 * mm(loopLengthMm(loop));
      node.geoms = [{
        name: `${id}_ring`, type: 'mesh', size: [1], rgba: [...NITRILE], dynamic: true,
        mass: +(Math.max(volume * RUBBER, 1e-6)).toFixed(7), condim: 3, ...shape,
      }];
      break;
    }
    case 'insert': {
      const [hole, depth] = INSERTS[p.size];
      const thread = metricThread(p.size);
      const minor = thread ? thread[1] - 1.0825 * thread[2] : hole * 0.6;
      const vol = Math.PI * (mm(hole / 2) ** 2 - mm(minor / 2) ** 2) * mm(depth);
      node.geoms = [
        ringGeom(`${id}_insert`, mm(hole / 2), mm(minor / 2), mm(depth), 0, BRASS_COLOR, {
          mass: +(Math.max(vol * BRASS, 1e-7)).toFixed(7),
        }),
      ];
      break;
    }
    case 'washer': {
      const [idDia, od, thick] = WASHERS[p.size];
      node.geoms = [ringGeom(`${id}_washer`, mm(od / 2), mm(idDia / 2), mm(thick), 0, BRIGHT)];
      break;
    }
    case 'magnet': {
      const [dia, thick] = MAGNETS[p.size];
      const sign = p.polarity === -1 ? -1 : 1;
      node.geoms = [
        cylinderGeom(`${id}_magnet`, mm(dia / 2), mm(thick), 0, BRIGHT, {
          mass: +(Math.PI * mm(dia / 2) ** 2 * mm(thick) * 7500).toFixed(7),
        }),
        visual(cylinderGeom(`${id}_north`, mm(dia * 0.22), mm(0.08), mm(sign * (thick / 2 + 0.04)), [0.85, 0.22, 0.22, 1])),
      ];
      break;
    }
    default:
      HARDWARE_PARTS[p.kind].build?.(node, p, id);
  }
  // A bought part collides as the hull of what it is drawn as. A ring is
  // concave, and left to the app's decomposition it is split into convex
  // pieces that know nothing of a seated part's silence — and its own mesh is
  // dropped from the model, which draws it a second time at the origin.
  for (const body of partBodies(node)) body.collision = 'hull';
  return node;
}

/** Every body of a part, the part itself first: a bearing is two. */
function partBodies(node: SceneNode): SceneNode[] {
  const out: SceneNode[] = [node];
  for (const c of node.children || []) if (c.hardwarePart?.piece) out.push(...partBodies(c));
  return out;
}

/**
 * Builds the part again from its spec, in place: same id, same pose, same
 * seat, and the same bodies under it that are not pieces of it — a wheel fixed
 * to a bearing's inner race stays fixed to the new one.
 */
export function rebuildPart(node: SceneNode, spec: HardwarePart): void {
  const was = node.hardwarePart;
  const fresh = hardwarePartNode({
    ...spec,
    ...(spec.seat ?? was?.seat ? { seat: spec.seat ?? was?.seat } : {}),
    ...(spec.fastens ?? was?.fastens ? { fastens: spec.fastens ?? was?.fastens } : {}),
  }, node.id);
  const keptUnder = (n: SceneNode | undefined) => (n?.children || []).filter((c) => !c.hardwarePart?.piece);
  // Out of the contact solver before, out of it after: a seated part, or one
  // fixed rigidly in a body (a runner in its cabinet, a motor under a deck).
  const wasQuiet = !!node.hardwarePart?.seat || node.geoms.filter((g) => g.role !== 'visual').every((g) => g.contype === 0);
  // Each moving piece of the new part takes over what the old one had: what
  // is fixed to it, what it is coupled or welded to, and where along its
  // joint it starts — a bushing moved to its housing stays there.
  // Matched by id, which every builder derives from the part's own: a spring
  // has many coils, all one kind of piece.
  const old = new Map(partBodies(node).slice(1).map((b) => [b.id, b]));
  // Where the old spec's builder put each piece, so a piece is judged moved
  // by how far it is from THAT, not from where the new size puts it: a spring
  // re-sized from 30 to 60 mm long kept its top at 30 mm, its range moved up
  // 30 mm to match, and rested 30 mm short of its free length.
  const built = new Map(was ? partBodies(hardwarePartNode(was, node.id)).slice(1).map((b) => [b.id, b.pos]) : []);
  for (const body of partBodies(fresh).slice(1)) {
    const was = old.get(body.id);
    if (!was) continue;
    const mine = keptUnder(was);
    if (mine.length) body.children = [...body.children, ...mine];
    // What the builder sets itself (a coil's coupling to its spring's top) is
    // the builder's; what was added afterwards is carried over.
    const builderCouples = body.coupleTargetId !== undefined;
    for (const key of ['coupleTargetId', 'coupleRatio', 'weldTargetId', 'weldRigid', 'weldBreakForceN', 'weldBreakTorqueNm', 'script'] as const) {
      if (builderCouples && (key === 'coupleTargetId' || key === 'coupleRatio')) continue;
      if (was[key] !== undefined) (body as unknown as Record<string, unknown>)[key] = was[key];
    }
    const joint = body.joints[0];
    const wasJoint = was.joints?.[0];
    if (joint?.type === 'slide' && joint.axis && joint.range && wasJoint?.type === 'slide') {
      // Started off its middle: kept there, its range moved to match.
      const home = built.get(body.id) ?? body.pos;
      const shift = [0, 1, 2].reduce((acc, k) => acc + ((was.pos[k] ?? 0) - (home[k] ?? 0)) * (joint.axis![k] ?? 0), 0);
      if (Math.abs(shift) > 1e-9) {
        body.pos = body.pos.map((v, k) => +(v + shift * (joint.axis![k] ?? 0)).toFixed(9));
        joint.range = [+(joint.range[0] - shift).toFixed(6), +(joint.range[1] - shift).toFixed(6)];
      }
    }
    if (wasJoint?.actuator?.ctrlValue !== undefined && joint?.actuator) joint.actuator.ctrlValue = wasJoint.actuator.ctrlValue;
  }
  // A shaft through a bearing's bore is the bore's size: it follows the bearing.
  if (fresh.hardwarePart?.kind === 'bearing') {
    const bore = String(BEARINGS[fresh.hardwarePart.size]?.[1] ?? '');
    for (const body of partBodies(fresh)) {
      for (const c of body.children) {
        if (c.hardwarePart?.kind === 'shaft' && c.hardwarePart.seat === 'bore' && c.hardwarePart.size !== bore && HARDWARE_PARTS.shaft.sizes.includes(bore)) {
          rebuildPart(c, { ...c.hardwarePart, size: bore });
        }
      }
    }
  }
  node.name = fresh.name;
  node.geoms = fresh.geoms;
  node.hardwarePart = fresh.hardwarePart;
  node.children = [...fresh.children, ...keptUnder(node)];
  // The part's own joints are left as they are: free when it stands on its
  // own, none when it is fixed in something. A rebuild never decides that.
  if (wasQuiet) quiet(node);
  // What rides on it fits itself to it again: a carriage to a profile's length.
  for (const child of node.children) {
    if (child.hardwarePart && !child.hardwarePart.piece) HARDWARE_PARTS[child.hardwarePart.kind].refit?.(child, node);
  }
}

/** Takes a part's geoms out of the contact solver; see note 1 at the top. */
export function quietHardwarePart(node: SceneNode): void {
  quiet(node);
}

function quiet(node: SceneNode) {
  for (const body of partBodies(node)) {
    for (const g of body.geoms) {
      if (g.role === 'visual') continue;
      g.contype = 0;
      g.conaffinity = 0;
    }
  }
}

// ---------------------------------------------------------------------------
// Seating
// ---------------------------------------------------------------------------

/** The cut piece a part is placed against: the pocket it drops into, or the bore it goes down. */
const SEAT_PIECE: Record<HardwareCutKind, string> = {
  bearing: 'pocket', nut_trap: 'pocket', nut_slot: 'slot', counterbore: 'head', insert: 'bore', insert_boss: 'bore', oring: 'groove', seal_cord: 'groove',
  rail_seat: 'channel', rod_clamp: 'bore', lm_housing: 'pocket', snap_hook: 'hook', snap_catch: 'window',
  magnet_pocket: 'pocket', standoff: 'bore', threaded_hole: 'bore',
};

export interface Seat {
  /** In the host body's compiled frame, which a child's pos is read in. */
  pos: number[];
  quat: number[];
  /** The part as this cut sizes it. */
  part: HardwarePart;
  /** For a screw: the far side of the hole, as a distance along the screw from where it bears, m. */
  gripM?: number;
}

/** Infers the nearest metric bolt size from a countersink shank diameter (mm). */
function inferBoltSizeFromShankMm(shankDiaMm: number, tapped: boolean): string {
  if (!(shankDiaMm > 0)) return 'M4';
  let best: string = 'M4';
  let bestErr = Infinity;
  for (const b of BOLTS) {
    const nom = tapped ? (metricThread(b)?.[1] ?? CLEARANCE_HOLES[b]) : CLEARANCE_HOLES[b];
    const err = Math.abs(nom - shankDiaMm);
    if (err < bestErr) {
      bestErr = err;
      best = b;
    }
  }
  return best;
}

/** Matches a metric bolt size to the closest wood_screw table key. */
function woodScrewSizeForBolt(boltSize: string, shankDiaMm: number): string {
  if (Object.hasOwn(WOOD_SCREWS, boltSize)) return boltSize;
  const targetDia = metricThread(boltSize)?.[1] ?? (shankDiaMm > 0 ? shankDiaMm : 4.0);
  let best = '#8';
  let bestErr = Infinity;
  for (const [key, [dia]] of Object.entries(WOOD_SCREWS)) {
    const err = Math.abs(dia - targetDia);
    if (err < bestErr) {
      bestErr = err;
      best = key;
    }
  }
  return best;
}

/**
 * Seat for a conical countersink cut group (created by `physics_cut(shape="countersink")`,
 * which writes `${host.id}_${group}_head` and `${host.id}_${group}_shank` geoms).
 * Accepts `wood_screw` (default) and `screw`.
 */
function countersinkSeat(host: SceneNode, group: string, kind?: AllHardwarePartKind): Seat | null {
  const partKind: AllHardwarePartKind = kind ?? 'wood_screw';
  if (partKind !== 'wood_screw' && partKind !== 'screw') return null;
  const geoms = host.geoms || [];
  const head = geoms.find(
    (g) => !g.csgDerived && g.csg === 'difference'
      && (g.name === `${host.id}_${group}_head` || g.name.endsWith(`_${group}_head`)),
  );
  const shank = geoms.find(
    (g) => !g.csgDerived && g.csg === 'difference' && g.type === 'cylinder'
      && (g.name === `${host.id}_${group}_shank` || g.name.endsWith(`_${group}_shank`)),
  );
  if (!head || !shank || !shank.cutAt || !shank.cutNormal) return null;

  const n = new THREE.Vector3(...(shank.cutNormal as [number, number, number])).normalize();
  const entry = new THREE.Vector3(...(shank.cutAt as [number, number, number]));
  const offset = csgFrameOffset(host);
  const at = (p: THREE.Vector3) => [
    p.x - (offset[0] ?? 0),
    p.y - (offset[1] ?? 0),
    p.z - (offset[2] ?? 0),
  ].map((v) => +v.toFixed(7));
  const quat = shank.quat ? [...shank.quat] : (() => {
    const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, 1), n);
    return [q.w, q.x, q.y, q.z];
  })();
  const shankDiaMm = (shank.size?.[0] ?? 0) * 2000;
  const boltSize = inferBoltSizeFromShankMm(shankDiaMm, !!shank.thread);
  const size = partKind === 'wood_screw' ? woodScrewSizeForBolt(boltSize, shankDiaMm) : boltSize;
  const through = surfaceUnder(host, shank.cutAt, shank.cutNormal)?.thickness ?? 0;

  return {
    pos: at(entry),
    quat,
    part: { kind: partKind as HardwarePartKind, size, lengthMm: 0 },
    gripM: Math.max(0, through),
  };
}

/**
 * Where a part goes in one of a body's hardware cuts, and what size it is.
 * Null when the body has no such cut, or the cut takes no part of this kind.
 */
export function seatFor(host: SceneNode, group: string, kind?: AllHardwarePartKind, lengthMm?: number): Seat | null {
  const spec = hardwareSpecOf(host.geoms || [], group);
  if (!spec) return countersinkSeat(host, group, kind);
  const partKind = (kind ?? PARTS_FOR_CUT[spec.kind][0]) as HardwarePartKind | undefined;
  if (!partKind || !PARTS_FOR_CUT[spec.kind].includes(partKind)) return null;
  const piece = (host.geoms || []).find((g) => g.hardware?.group === group && g.hardware.part === SEAT_PIECE[spec.kind] && !g.csgDerived);
  if (partKind === 'oring' && piece) return ringSeat(host, piece, spec.size);
  if (!piece?.pos || !piece.size) return null;

  const n = new THREE.Vector3(...(spec.normal as [number, number, number])).normalize();
  const reach = piece.cutDepth ?? 0;
  // A blind cut's cutter runs from `reach` inside the surface to the overshoot
  // outside it, so the surface is `reach - half` out from the cutter's centre.
  // A box keeps its half-length third, a cylinder second.
  const half = (piece.type === 'box' ? piece.size[2] : piece.size[1]) ?? 0;
  const entry = new THREE.Vector3(...(piece.pos as [number, number, number])).addScaledVector(n, reach - half);
  const offset = csgFrameOffset(host);
  const quat = piece.quat ? [...piece.quat] : (() => {
    const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, 1), n);
    return [q.w, q.x, q.y, q.z];
  })();
  const at = (p: THREE.Vector3) => [p.x - (offset[0] ?? 0), p.y - (offset[1] ?? 0), p.z - (offset[2] ?? 0)].map((v) => +v.toFixed(7));

  switch (partKind) {
    case 'bearing': {
      const width = mm(BEARINGS[spec.size][2]);
      return { pos: at(entry.clone().addScaledVector(n, -width / 2)), quat, part: { kind: 'bearing', size: spec.size } };
    }
    case 'nut': {
      if (spec.kind === 'nut_slot' && piece.cutAt && piece.cutNormal) {
        // Sideways nut slot: nut sits at `slot.cutAt` with its axis along `n`
        // (bolt axis), its corners along `dir` (slot entry direction), and its
        // opposite flats parallel to the slot walls (`n × dir`).
        const dir = new THREE.Vector3(...(piece.cutNormal as [number, number, number])).normalize();
        const yAxis = new THREE.Vector3().crossVectors(n, dir).normalize();
        const basis = new THREE.Matrix4().makeBasis(dir, yAxis, n);
        const q = new THREE.Quaternion().setFromRotationMatrix(basis);
        const centre = new THREE.Vector3(...(piece.cutAt as [number, number, number]));
        return {
          pos: at(centre),
          quat: [q.w, q.x, q.y, q.z].map((v) => +v.toFixed(9)),
          part: { kind: 'nut', size: spec.size },
        };
      }
      // On the floor of its trap, where it ends up once it has dropped in.
      const height = mm(HEX_NUTS[spec.size][1]);
      return { pos: at(entry.clone().addScaledVector(n, -(reach - height / 2))), quat, part: { kind: 'nut', size: spec.size } };
    }
    case 'screw': {
      if (spec.kind === 'counterbore') {
        // Bearing on the counterbore's floor, through the rest of the part.
        const floor = entry.clone().addScaledVector(n, -reach);
        const through = surfaceUnder(host, spec.at, spec.normal)?.thickness ?? reach;
        return {
          pos: at(floor),
          quat,
          part: { kind: 'screw', size: spec.size, lengthMm: 0, ...(spec.washer ? { washer: true } : {}) },
          gripM: Math.max(0, through - reach),
        };
      }
      // Into an insert, from outside: bearing on the surface, as deep as the insert.
      return { pos: at(entry), quat, part: { kind: 'screw', size: spec.size, lengthMm: screwLengthAtMost(reach * 1000) }, gripM: 0 };
    }
    case 'mgn_rail': {
      // Bedded on the channel floor, along it: the channel's turn is the rail's.
      const floor = entry.clone().addScaledVector(n, -reach);
      return { pos: at(floor), quat, part: { kind: 'mgn_rail', size: spec.size, lengthMm: spec.lengthMm ?? 300 } };
    }
    case 'linear_rod': {
      // Pushed to the bottom of its socket, standing out of it along the normal.
      const length = mm(lengthMm ?? HARDWARE_PARTS.linear_rod.defaultLengthMm!);
      const centre = entry.clone().addScaledVector(n, -reach + length / 2);
      return { pos: at(centre), quat, part: { kind: 'linear_rod', size: spec.size, lengthMm: +(length * 1000).toFixed(3) } };
    }
    case 'insert': {
      const depth = mm(INSERTS[spec.size][1]);
      return { pos: at(entry.clone().addScaledVector(n, -depth / 2)), quat, part: { kind: 'insert', size: spec.size } };
    }
    case 'washer': {
      const thick = mm(WASHERS[spec.size][2]);
      return { pos: at(entry.clone().addScaledVector(n, -(reach - thick / 2))), quat, part: { kind: 'washer', size: spec.size } };
    }
    case 'magnet': {
      const thick = mm(MAGNETS[spec.size][1]);
      return { pos: at(entry.clone().addScaledVector(n, -thick / 2)), quat, part: { kind: 'magnet', size: spec.size } };
    }
    default:
      return null;
  }
}

/**
 * An O-ring lying in its groove: on the floor of a face or rim groove, round
 * the floor of a piston groove, against the floor of a bore groove — where it
 * sits before anything squeezes it.
 */
function ringSeat(host: SceneNode, piece: SceneGeom, size: string): Seat | null {
  const cord = mm(cordOf(size));
  const offset = csgFrameOffset(host);
  const at = (p: THREE.Vector3) => [p.x - (offset[0] ?? 0), p.y - (offset[1] ?? 0), p.z - (offset[2] ?? 0)].map((v) => +v.toFixed(7));
  const n = new THREE.Vector3(...((piece.cutNormal ?? [0, 0, 1]) as [number, number, number])).normalize();
  const reach = piece.cutDepth ?? 0;
  const part = (path: number[][]): HardwarePart => ({ kind: 'oring', size, path: path.map(([x, y]) => [+x.toFixed(7), +y.toFixed(7)]) });

  if (piece.type === 'mesh') {
    // A rim groove's prism is baked into the body frame; its frame is the cut's.
    const path = rimCentreline(piece);
    if (!path) return null;
    const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, 1), n);
    if (piece.cutTwist) q.multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), piece.cutTwist));
    const under = surfaceUnder(host, piece.cutAt ?? [0, 0, 0], piece.cutNormal ?? [0, 0, 1], piece);
    const entry = new THREE.Vector3(...((under?.entry ?? piece.cutAt ?? [0, 0, 0]) as [number, number, number]));
    return { pos: at(entry.addScaledVector(n, -(reach - cord / 2))), quat: [q.w, q.x, q.y, q.z], part: part(path) };
  }
  if (!piece.pos || !piece.size || !piece.quat) return null;
  const outer = piece.size[0];
  const inner = piece.ringInner ?? 0;
  const centre = new THREE.Vector3(...(piece.pos as [number, number, number]));
  const seal = piece.hardware?.seal;
  if (seal === 'piston') return { pos: at(centre), quat: [...piece.quat], part: part(circleLoop(inner + cord / 2)) };
  if (seal === 'bore') return { pos: at(centre), quat: [...piece.quat], part: part(circleLoop(outer - cord / 2)) };
  // A face groove: round the middle of it, on the floor.
  const entry = centre.addScaledVector(n, reach - (piece.size[1] ?? 0));
  return { pos: at(entry.addScaledVector(n, -(reach - cord / 2))), quat: [...piece.quat], part: part(circleLoop((outer + inner) / 2)) };
}

/**
 * Makes `node` the part that sits in `host`'s cut `group`, and moves it there.
 * It should already be a child of `host`. Returns false when it cannot go there.
 */
export function seatPart(node: SceneNode, host: SceneNode, group: string, lengthMm?: number): boolean {
  const kind = node.hardwarePart?.kind as AllHardwarePartKind | undefined;
  const seat = kind && seatFor(host, group, kind, node.hardwarePart?.lengthMm);
  if (!seat) return false;
  const part: HardwarePart = { ...node.hardwarePart!, ...seat.part, seat: group };
  if (kind === 'screw' || kind === 'wood_screw') {
    if (kind === 'screw') part.washer = Boolean(seat.part.washer);
    part.lengthMm = lengthMm ?? (seat.part.lengthMm || node.hardwarePart?.lengthMm || HARDWARE_PARTS[kind].defaultLengthMm!);
  }
  node.pos = seat.pos;
  node.quat = seat.quat;
  delete node.euler;
  delete node.rot;
  node.joints = [];
  rebuildPart(node, part);
  quiet(node);
  return true;
}

/**
 * Moves every part seated in `host` back onto its cut, after the cuts or the
 * frame they are read in have changed. A part whose cut is gone stays where it
 * is, rigid to the body, and is no longer seated.
 */
export function reseatHardware(host: SceneNode): void {
  for (const child of host.children || []) {
    const group = child.hardwarePart?.seat;
    if (!group || child.hardwarePart?.piece) continue;
    const seat = seatFor(host, group, child.hardwarePart!.kind, child.hardwarePart!.lengthMm);
    if (!seat) {
      delete child.hardwarePart!.seat;
      continue;
    }
    child.pos = seat.pos;
    child.quat = seat.quat;
    const isHardwareCut = !!hardwareSpecOf(host.geoms || [], group);
    const size = isHardwareCut ? seat.part.size : child.hardwarePart!.size;
    // An O-ring follows its groove's shape as well as its size, a rail its seat's length.
    const path = seat.part.path;
    const samePath = !path || JSON.stringify(path) === JSON.stringify(child.hardwarePart!.path);
    const length = child.hardwarePart!.kind === 'mgn_rail' ? seat.part.lengthMm : undefined;
    const sameLength = length === undefined || length === child.hardwarePart!.lengthMm;
    const washer = isHardwareCut && child.hardwarePart!.kind === 'screw' ? Boolean(seat.part.washer) : undefined;
    const sameWasher = washer === undefined || washer === Boolean(child.hardwarePart!.washer);
    if (size !== child.hardwarePart!.size || !samePath || !sameLength || !sameWasher) {
      rebuildPart(child, {
        ...child.hardwarePart!,
        size,
        ...(path ? { path } : {}),
        ...(length !== undefined ? { lengthMm: length } : {}),
        ...(washer !== undefined ? { washer } : {}),
      });
    }
  }
}

/** True when some part in `host` is seated in `group`. */
export function seatedIn(host: SceneNode, group: string): SceneNode | undefined {
  return (host.children || []).find((c) => c.hardwarePart?.seat === group && !c.hardwarePart.piece);
}

// ---------------------------------------------------------------------------
// Fastening
// ---------------------------------------------------------------------------

function findPath(nodes: SceneNode[], id: string, trail: SceneNode[] = []): SceneNode[] | null {
  for (const n of nodes) {
    const here = [...trail, n];
    if (n.id === id) return here;
    const below = findPath(n.children || [], id, here);
    if (below) return below;
  }
  return null;
}

/** A body's world matrix as the document places it: its own pose on its parents'. */
export function documentWorldMatrix(scene: SceneGraph, id: string): THREE.Matrix4 | null {
  const path = findPath(scene.nodes, id);
  if (!path) return null;
  let m: THREE.Matrix4 | undefined;
  for (const n of path) m = getNodeWorldTransform(n, m);
  return m ?? null;
}

/** A body's world-space axis-aligned bounding box from its positive source geoms, in metres. */
export function nodeWorldAabb(scene: SceneGraph, node: SceneNode): { min: THREE.Vector3; max: THREE.Vector3 } | null {
  const b = sourcePositiveBounds(node);
  const m = documentWorldMatrix(scene, node.id);
  if (!b || !m) return null;
  const off = csgFrameOffset(node);
  const box = new THREE.Box3();
  for (const x of [b.min[0], b.max[0]]) {
    for (const y of [b.min[1], b.max[1]]) {
      for (const z of [b.min[2], b.max[2]]) {
        box.expandByPoint(
          new THREE.Vector3(x - (off[0] ?? 0), y - (off[1] ?? 0), z - (off[2] ?? 0)).applyMatrix4(m),
        );
      }
    }
  }
  return { min: box.min, max: box.max };
}

/**
 * Contact/seam midpoint between two bodies in world metres, computed from their
 * world AABBs (midpoint of the overlap interval on touching/overlapping axes,
 * and midpoint of the closest gap on separated axes). Falls back to the midpoint
 * of their world origins if either body has no positive geometry bounds.
 */
export function sharedSeamPoint(scene: SceneGraph, nodeA: SceneNode, nodeB: SceneNode): [number, number, number] {
  const boxA = nodeWorldAabb(scene, nodeA);
  const boxB = nodeWorldAabb(scene, nodeB);
  if (boxA && boxB) {
    return [
      0.5 * (Math.max(boxA.min.x, boxB.min.x) + Math.min(boxA.max.x, boxB.max.x)),
      0.5 * (Math.max(boxA.min.y, boxB.min.y) + Math.min(boxA.max.y, boxB.max.y)),
      0.5 * (Math.max(boxA.min.z, boxB.min.z) + Math.min(boxA.max.z, boxB.max.z)),
    ];
  }
  const mA = documentWorldMatrix(scene, nodeA.id);
  const mB = documentWorldMatrix(scene, nodeB.id);
  const pA = mA ? new THREE.Vector3().setFromMatrixPosition(mA) : new THREE.Vector3(...(nodeA.pos as [number, number, number]));
  const pB = mB ? new THREE.Vector3().setFromMatrixPosition(mB) : new THREE.Vector3(...(nodeB.pos as [number, number, number]));
  const mid = pA.add(pB).multiplyScalar(0.5);
  return [mid.x, mid.y, mid.z];
}

export interface FastenTarget {
  node: SceneNode;
  /** How far along the screw, from where it bears, its thread can reach into this body, m. */
  reachM: number;
  /**
   * When fastening into a mating `nut_trap` or `nut_slot`, the distance from
   * where the screw bears to the far side of the nut, m. The auto-selected
   * standard screw length must be at least this long so it passes through the
   * nut rather than stopping short of it.
   */
  minReachM?: number;
}

/**
 * The body a screw seated in `host` would screw into: the nearest hole in any
 * other body that lies on the screw's line, past the far side of `host`.
 *
 * Holes are read from the document, as mate snapping reads them
 * (mateFeatures.documentAxes): after a boolean all that is left on screen is a
 * ring of vertices, and the cut that made the hole still has its exact axis.
 */
export function fastenTargetFor(scene: SceneGraph, host: SceneNode, screw: SceneNode, gripM: number): FastenTarget | null {
  const screwWorld = documentWorldMatrix(scene, screw.id);
  if (!screwWorld) return null;
  const S = new THREE.Vector3().setFromMatrixPosition(screwWorld);
  const down = new THREE.Vector3(0, 0, -1).transformDirection(screwWorld);
  const thread = metricThread(screw.hardwarePart!.size);
  const wood = WOOD_SCREWS[screw.hardwarePart!.size];
  const d = (thread ? thread[1] : wood ? wood[0] : 3) / 1000;
  const skip = new Set<string>();
  const mark = (n: SceneNode) => { skip.add(n.id); (n.children || []).forEach(mark); };
  mark(host);
  for (const n of findPath(scene.nodes, host.id) ?? []) skip.add(n.id);

  const nutReachM = (n: SceneNode, world: THREE.Matrix4, offset: number[], g: SceneGeom): number | undefined => {
    const hw = g.hardware;
    if (!hw || (hw.kind !== 'nut_trap' && hw.kind !== 'nut_slot')) return undefined;
    const nutH = (HEX_NUTS[hw.size]?.[1] ?? 0) / 1000;
    if (nutH <= 0) return undefined;
    const geoms = csgSourceGeoms(n);
    const offsetVec = new THREE.Vector3(offset[0] ?? 0, offset[1] ?? 0, offset[2] ?? 0);
    if (hw.kind === 'nut_trap') {
      const pocket = geoms.find((x) => x.hardware?.group === hw.group && x.hardware.part === 'pocket');
      if (!pocket?.pos || !pocket.size) return undefined;
      const pNLocal = new THREE.Vector3(...((pocket.cutNormal ?? [0, 0, 1]) as [number, number, number])).normalize();
      const pReach = pocket.cutDepth ?? 0;
      const pHalf = pocket.size[1] ?? 0;
      const pEntryLocal = new THREE.Vector3(...(pocket.pos as [number, number, number])).addScaledVector(pNLocal, pReach - pHalf);
      const pFloorLocal = pEntryLocal.clone().addScaledVector(pNLocal, -pReach);
      const pTopLocal = pFloorLocal.clone().addScaledVector(pNLocal, nutH);
      const pFloorW = pFloorLocal.sub(offsetVec).applyMatrix4(world);
      const pTopW = pTopLocal.sub(offsetVec).applyMatrix4(world);
      const farEnd = Math.max(pFloorW.sub(S).dot(down), pTopW.sub(S).dot(down));
      return farEnd > gripM ? farEnd : undefined;
    }
    const slot = geoms.find((x) => x.hardware?.group === hw.group && x.hardware.part === 'slot');
    if (!slot?.pos) return undefined;
    const slotW = new THREE.Vector3(...(slot.pos as [number, number, number])).sub(offsetVec).applyMatrix4(world);
    const farEnd = slotW.sub(S).dot(down) + nutH / 2;
    return farEnd > gripM ? farEnd : undefined;
  };

  let best: FastenTarget | null = null;
  let bestStart = Infinity;
  const visit = (n: SceneNode) => {
    if (!skip.has(n.id) && !isBoughtIn(n)) {
      const world = documentWorldMatrix(scene, n.id);
      const offset = csgFrameOffset(n);
      for (const g of world ? csgSourceGeoms(n) : []) {
        if (g.type !== 'cylinder' || g.csg !== 'difference') continue;
        const f = g.fromto && g.fromto.length >= 6 ? fromtoFrame(g.fromto) : { matrix: geomMatrixOf(g), halfLen: g.size?.[1] ?? 0 };
        const local = new THREE.Vector3().setFromMatrixPosition(f.matrix).sub(new THREE.Vector3(offset[0] ?? 0, offset[1] ?? 0, offset[2] ?? 0));
        const centre = local.applyMatrix4(world!);
        const axis = new THREE.Vector3(0, 0, 1).transformDirection(f.matrix).transformDirection(world!);
        if (Math.abs(axis.dot(down)) < 0.98) continue;
        const along = centre.clone().sub(S).dot(down);
        const across = centre.clone().sub(S).addScaledVector(down, -along).length();
        if (across > Math.max(0.0006, (g.size?.[0] ?? 0) * 0.5)) continue;
        const half = f.halfLen ?? 0;
        const start = along - half;
        const end = along + half;
        // Past the host's far side (a little slack for faces that touch), and
        // close enough to it that a screw this size could reach.
        if (end < gripM + 0.0005 || start > gripM + 3 * d + 0.03) continue;
        if (start < bestStart) {
          bestStart = start;
          const minReachM = nutReachM(n, world!, offset, g);
          const reachM = minReachM !== undefined
            ? Math.max(minReachM, Math.min(end, Math.max(start, gripM) + 2.5 * d))
            : Math.min(end, Math.max(start, gripM) + 2.5 * d);
          best = { node: n, reachM, ...(minReachM !== undefined ? { minReachM } : {}) };
        }
      }
    }
    (n.children || []).forEach(visit);
  };
  scene.nodes.forEach(visit);
  return best;
}

/**
 * The length a seated screw should be and, if it reaches one, the body it
 * fastens. Into nothing, it is the grip plus the engagement a thread of its
 * size wants, so it shows what still needs a part to go into.
 */
export function screwFit(scene: SceneGraph, host: SceneNode, screw: SceneNode, gripM: number): { lengthMm: number; target: SceneNode | null } {
  const thread = metricThread(screw.hardwarePart!.size);
  const wood = WOOD_SCREWS[screw.hardwarePart!.size];
  const d = (thread ? thread[1] : wood ? wood[0] : 3) / 1000;
  const target = fastenTargetFor(scene, host, screw, gripM);
  if (target?.minReachM !== undefined) {
    return { lengthMm: screwLengthAtLeast(target.minReachM * 1000), target: target.node };
  }
  const reach = target ? target.reachM : gripM + 1.5 * d;
  return { lengthMm: screwLengthAtMost(reach * 1000), target: target?.node ?? null };
}

/**
 * Welds `target` to `host`, for the screw that holds them. False when the
 * target is already welded to something, which this will not overwrite.
 */
export function fasten(screw: SceneNode, host: SceneNode, target: SceneNode): boolean {
  if (target.weldTargetId && target.weldTargetId !== host.id) return false;
  target.weldTargetId = host.id;
  target.weldRigid = true;
  screw.hardwarePart = { ...screw.hardwarePart!, fastens: target.id };
  return true;
}

/**
 * Before `doomed` bodies are taken out of the scene: removes the welds their
 * screws made, unless another screw that stays holds the same two together.
 * Mutates `scene`.
 */
export function releaseFastenings(scene: SceneGraph, doomed: ReadonlySet<string>): void {
  const holds: { host: string; target: string; screw: string; gone: boolean }[] = [];
  const walk = (nodes: SceneNode[], parent: SceneNode | null, gone: boolean) => {
    for (const n of nodes) {
      const isGone = gone || doomed.has(n.id);
      if (n.hardwarePart?.fastens && parent) holds.push({ host: parent.id, target: n.hardwarePart.fastens, screw: n.id, gone: isGone });
      walk(n.children || [], n, isGone);
    }
  };
  walk(scene.nodes, null, false);
  for (const h of holds) {
    if (!h.gone) continue;
    if (holds.some((o) => !o.gone && o.host === h.host && o.target === h.target)) continue;
    const target = findPath(scene.nodes, h.target)?.at(-1);
    if (target && target.weldTargetId === h.host) {
      delete target.weldTargetId;
      delete target.weldRigid;
    }
  }
}

/** The next size up or down the part's list, for a size-stepping key. */
export function stepPartSize(spec: HardwarePart, step: 1 | -1): string {
  const sizes = HARDWARE_PARTS[spec.kind].sizes;
  const i = sizes.indexOf(spec.size);
  return sizes[Math.min(sizes.length - 1, Math.max(0, (i < 0 ? 0 : i) + step))];
}

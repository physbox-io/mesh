import type { SceneGraph, SceneNode } from '../types/scene';

/**
 * Sweeps a hollow circular cross-section `[rInner(i), rOuter(i)]` along a smooth
 * 3D spine curve `spine[0..N]` using parallel-transport (Bishop) frames, capped
 * cleanly with annular rings at both ends so the resulting mesh is 100% manifold,
 * watertight, and outward-wound (`volume > 0`).
 *
 * Returns both Z-up `renderVertices` (for MuJoCo / dynamic rendering) and Y-up
 * `vertices` (`[x, z, -y]`, inverse of `mjcf.ts`'s `(x, y, z) -> (x, -z, y)`).
 */
function buildSweptHollowTubeMesh(
  spine: [number, number, number][],
  rOuter: number[],
  rInner: number[],
  nSeg = 24,
): { vertices: number[]; renderVertices: number[]; faces: number[] } {
  const nPts = spine.length;
  const vertices: number[] = [];
  const faces: number[] = [];

  const sub = (a: [number, number, number], b: [number, number, number]): [number, number, number] => [
    a[0] - b[0],
    a[1] - b[1],
    a[2] - b[2],
  ];
  const cross = (a: [number, number, number], b: [number, number, number]): [number, number, number] => [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
  const dot = (a: [number, number, number], b: [number, number, number]): number =>
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const norm = (v: [number, number, number]): [number, number, number] => {
    const l = Math.hypot(v[0], v[1], v[2]) || 1;
    return [v[0] / l, v[1] / l, v[2] / l];
  };

  const tangents: [number, number, number][] = [];
  for (let i = 0; i < nPts; i++) {
    const prev = spine[Math.max(0, i - 1)];
    const next = spine[Math.min(nPts - 1, i + 1)];
    tangents.push(norm(sub(next, prev)));
  }

  const normals: [number, number, number][] = [];
  const binormals: [number, number, number][] = [];
  const t0 = tangents[0];
  const seed: [number, number, number] = Math.abs(t0[1]) < 0.85 ? [0, 1, 0] : [0, 0, 1];
  let bCur = norm(cross(t0, seed));
  let nCur = norm(cross(bCur, t0));
  normals.push(nCur);
  binormals.push(bCur);

  for (let i = 1; i < nPts; i++) {
    const t = tangents[i];
    const dtn = dot(nCur, t);
    let nProj: [number, number, number] = [
      nCur[0] - dtn * t[0],
      nCur[1] - dtn * t[1],
      nCur[2] - dtn * t[2],
    ];
    if (Math.hypot(nProj[0], nProj[1], nProj[2]) < 1e-5) {
      nProj = cross(bCur, t);
    }
    nCur = norm(nProj);
    bCur = norm(cross(t, nCur));
    normals.push(nCur);
    binormals.push(bCur);
  }

  const pushPt = (x: number, y: number, z: number) => {
    vertices.push(+x.toFixed(6), +y.toFixed(6), +z.toFixed(6));
  };

  // Outer wall rings
  for (let i = 0; i < nPts; i++) {
    const c = spine[i];
    const n = normals[i];
    const b = binormals[i];
    const ro = rOuter[i];
    for (let j = 0; j < nSeg; j++) {
      const th = (j / nSeg) * Math.PI * 2;
      const ct = Math.cos(th);
      const st = Math.sin(th);
      pushPt(
        c[0] + ro * (ct * n[0] + st * b[0]),
        c[1] + ro * (ct * n[1] + st * b[1]),
        c[2] + ro * (ct * n[2] + st * b[2]),
      );
    }
  }

  // Inner airway rings
  const innerOffset = nPts * nSeg;
  for (let i = 0; i < nPts; i++) {
    const c = spine[i];
    const n = normals[i];
    const b = binormals[i];
    const ri = rInner[i];
    for (let j = 0; j < nSeg; j++) {
      const th = (j / nSeg) * Math.PI * 2;
      const ct = Math.cos(th);
      const st = Math.sin(th);
      pushPt(
        c[0] + ri * (ct * n[0] + st * b[0]),
        c[1] + ri * (ct * n[1] + st * b[1]),
        c[2] + ri * (ct * n[2] + st * b[2]),
      );
    }
  }

  // Outer wall quads (outward normal +e_r)
  for (let i = 0; i + 1 < nPts; i++) {
    for (let j = 0; j < nSeg; j++) {
      const jNext = (j + 1) % nSeg;
      const a = i * nSeg + j;
      const b = (i + 1) * nSeg + j;
      const c = (i + 1) * nSeg + jNext;
      const d = i * nSeg + jNext;
      faces.push(a, c, b, a, d, c);
    }
  }

  // Inner airway quads (outward normal -e_r into hollow bore)
  for (let i = 0; i + 1 < nPts; i++) {
    for (let j = 0; j < nSeg; j++) {
      const jNext = (j + 1) % nSeg;
      const a = innerOffset + i * nSeg + j;
      const b = innerOffset + (i + 1) * nSeg + j;
      const c = innerOffset + (i + 1) * nSeg + jNext;
      const d = innerOffset + i * nSeg + jNext;
      faces.push(a, b, c, a, c, d);
    }
  }

  // Start annular cap (outward normal -T_0)
  for (let j = 0; j < nSeg; j++) {
    const jNext = (j + 1) % nSeg;
    const o0 = j;
    const o1 = jNext;
    const i0 = innerOffset + j;
    const i1 = innerOffset + jNext;
    faces.push(o0, i1, o1, o0, i0, i1);
  }

  // End annular cap (outward normal +T_{N-1})
  const topOut = (nPts - 1) * nSeg;
  const topIn = innerOffset + (nPts - 1) * nSeg;
  for (let j = 0; j < nSeg; j++) {
    const jNext = (j + 1) % nSeg;
    const o0 = topOut + j;
    const o1 = topOut + jNext;
    const i0 = topIn + j;
    const i1 = topIn + jNext;
    faces.push(o0, o1, i1, o0, i1, i0);
  }

  const yUpVertices = new Array<number>(vertices.length);
  for (let i = 0; i + 2 < vertices.length; i += 3) {
    yUpVertices[i] = vertices[i];
    yUpVertices[i + 1] = vertices[i + 2];
    yUpVertices[i + 2] = -vertices[i + 1];
  }
  return { vertices: yUpVertices, renderVertices: vertices, faces };
}

/** Smooth hollow conical grenadilla oboe bore from staple neck (x=-0.30) to flared bell (x=+0.30). */
function generateConicalOboeMesh() {
  const nPts = 28;
  const spine: [number, number, number][] = [];
  const rOuter: number[] = [];
  const rInner: number[] = [];
  for (let i = 0; i < nPts; i++) {
    const u = i / (nPts - 1);
    const x = -0.30 + 0.60 * u;
    // True narrow conical oboe bore: 3.6 mm at upper joint -> 11.4 mm at bell (conical taper, flareRatio < 2.4)
    const ri = 0.0036 + 0.0068 * u + 0.0010 * Math.pow(u, 3.0);
    const wall = 0.0052 + 0.0012 * Math.sin(Math.PI * u);
    spine.push([x, 0, 0]);
    rInner.push(ri);
    rOuter.push(ri + wall);
  }
  return buildSweptHollowTubeMesh(spine, rOuter, rInner, 24);
}

/** Folded brass tenor slide-trombone bell, gooseneck receiver & tuning bow section (continuous hollow manifold tube). */
function generateTromboneBellSectionMesh() {
  const spine: [number, number, number][] = [];
  const rOuter: number[] = [];
  const rInner: number[] = [];

  // 1. Slide-receiver gooseneck connecting the rear end of `inner_slide_bot` (-0.03, -0.016, -0.028)
  //    smoothly back and across in Y to the rear tuning-bow entry (-0.26, +0.078, -0.028)
  const bellY = 0.078;
  const bellZ = 0.096;
  const neckPts = 12;
  for (let i = 0; i < neckPts; i++) {
    const u = i / (neckPts - 1);
    const s = 0.5 - 0.5 * Math.cos(Math.PI * u); // smooth S-curve in Y
    const x = -0.03 - 0.23 * u;
    const y = -0.016 + (bellY - -0.016) * s;
    const z = -0.028;
    spine.push([x, y, z]);
    const ri = 0.0062 + 0.0006 * u;
    rInner.push(ri);
    rOuter.push(ri + 0.0012);
  }

  // 2. Rear tuning bow (U-bend at x = -0.26..-0.335 m, y = bellY) sweeping from z = -0.028 up to z = bellZ
  const bowPts = 16;
  for (let i = 1; i < bowPts; i++) {
    const th = (i / (bowPts - 1)) * Math.PI; // 0 (bottom) -> pi (top)
    const x = -0.26 - 0.075 * Math.sin(th);
    const z = -0.028 + (bellZ - -0.028) * (0.5 - 0.5 * Math.cos(th));
    spine.push([x, bellY, z]);
    rInner.push(0.0068 + 0.0012 * (i / (bowPts - 1)));
    rOuter.push(0.0080 + 0.0012 * (i / (bowPts - 1)));
  }

  // 3. Forward bell stem + exponential Bessel horn flare (x = -0.26 -> +0.26 m) — cleanly clears slide tubes!
  const bellPts = 24;
  for (let i = 1; i <= bellPts; i++) {
    const u = i / bellPts;
    const x = -0.26 + 0.52 * u;
    const ri = 0.0080 + 0.014 * u + 0.080 * Math.pow(u, 3.2);
    const wall = 0.0012 + 0.0005 * u;
    spine.push([x, bellY, bellZ]);
    rInner.push(ri);
    rOuter.push(ri + wall);
  }
  return buildSweptHollowTubeMesh(spine, rOuter, rInner, 24);
}

/** U-shaped telescoping outer brass slide for the trombone (moves along +X on `trombone_slide`). */
function generateTromboneOuterSlideMesh() {
  const spine: [number, number, number][] = [];
  const rOuter: number[] = [];
  const rInner: number[] = [];

  // Upper outer slide leg: x = 0.0 -> 0.46 m
  const legPts = 10;
  for (let i = 0; i < legPts; i++) {
    const u = i / (legPts - 1);
    spine.push([0.46 * u, -0.016, 0.014]);
    rInner.push(0.0068);
    rOuter.push(0.0080);
  }
  // Front U-crook at x = 0.46..0.50 m
  const crookPts = 10;
  for (let i = 1; i < crookPts; i++) {
    const th = (i / crookPts) * Math.PI;
    const x = 0.46 + 0.038 * Math.sin(th);
    const z = 0.014 - 0.042 * (0.5 - 0.5 * Math.cos(th));
    spine.push([x, -0.016, z]);
    rInner.push(0.0068);
    rOuter.push(0.0080);
  }
  // Lower outer slide leg: x = 0.46 -> 0.0 m
  for (let i = 0; i < legPts; i++) {
    const u = i / (legPts - 1);
    spine.push([0.46 * (1 - u), -0.016, -0.028]);
    rInner.push(0.0068);
    rOuter.push(0.0080);
  }
  return buildSweptHollowTubeMesh(spine, rOuter, rInner, 20);
}

/**
 * Reed & Slide Wind Trio Showcase:
 *  1. Diatonic Harmonica (Free-Reed Comb) — hollow CSG pearwood comb chambers + brass reed plates
 *     playing an expressive blues lick with breath-pressure pitch bending (`exciter: 'free_reed'`).
 *  2. Conical Grenadilla Oboe (Double Reed) — real hollow conical bore + CSG fingerholes +
 *     4 hinged silver pad keys + opposing cane double-reed blades (`exciter: 'double_reed'`).
 *  3. Tenor Brass Slide Trombone (Continuous Slide Bore) — hollow flared brass bell + telescoping
 *     U-slide on a MuJoCo `slide` joint wired to `slideJoint` playing a smooth brass glissando!
 */
export const reedAndSlideWindsPreset: SceneGraph = (() => {
  const oboeMesh = generateConicalOboeMesh();
  const tromboneBellMesh = generateTromboneBellSectionMesh();
  const tromboneSlideMesh = generateTromboneOuterSlideMesh();

  // Oboe CSG tonehole stations along the 0.60 m conical bore (x in [-0.30, +0.30])
  const oboeHoleStations = [
    { idx: 1, x: 0.020, frac: (0.020 - -0.30) / 0.60, diaMm: 6.2 },
    { idx: 2, x: 0.075, frac: (0.075 - -0.30) / 0.60, diaMm: 6.8 },
    { idx: 3, x: 0.130, frac: (0.130 - -0.30) / 0.60, diaMm: 7.4 },
    { idx: 4, x: 0.185, frac: (0.185 - -0.30) / 0.60, diaMm: 8.2 },
  ];

  const makeOboeKey = (idx: number, xHole: number): SceneNode => ({
    id: `oboe_key_body_${idx}`,
    name: `Oboe Silver Key ${idx}`,
    type: 'body',
    pos: [xHole, -0.016, 0.016],
    deformMaterial: 'softMetal',
    joints: [
      {
        name: `oboe_key_${idx}`,
        type: 'hinge',
        axis: [1, 0, 0],
        pos: [0, 0, 0],
        stiffness: 4.5,
        springref: 0,
        damping: 0.02,
        limited: true,
        range: [0, 22],
      },
    ],
    geoms: [
      {
        name: `oboe_key_lever_${idx}`,
        type: 'capsule',
        fromto: [0, 0, 0, 0, 0.016, 0.002],
        size: [0.0016],
        mass: 0.005,
        rgba: [0.88, 0.90, 0.95, 1],
        contype: 0,
        conaffinity: 0,
      },
      {
        name: `oboe_pad_cup_${idx}`,
        type: 'cylinder',
        pos: [0, 0.016, 0.001],
        size: [0.0054, 0.0015],
        mass: 0.006,
        rgba: [0.92, 0.94, 0.98, 1],
        contype: 0,
        conaffinity: 0,
      },
    ],
    children: [],
  });

  // 1. Diatonic Harmonica (Free-Reed Comb) — front cradle (y = -0.18 m)
  const harmonicaChambers = [-0.036, -0.018, 0.0, 0.018, 0.036].map((xPos, idx) => ({
    name: `comb_chamber_${idx + 1}`,
    type: 'box' as const,
    size: [0.0065, 0.013, 0.0042] as [number, number, number],
    pos: [xPos, -0.002, 0] as [number, number, number],
    csg: 'difference' as const,
    rgba: [0.22, 0.12, 0.06, 1] as [number, number, number, number],
  }));

  const harmonica: SceneNode = {
    id: 'diatonic_harmonica',
    name: 'Diatonic Harmonica (Free Reed)',
    type: 'body',
    pos: [0, -0.18, 0.055],
    deformMaterial: 'hardwood',
    csgEnabled: true,
    collision: 'hull',
    windInstrument: {
      exciter: 'free_reed',
      breathKPa: 0,
      embouchureHz: 523.25,
      freeReedBendCents: 120,
      vibratoRateHz: 5.4,
      vibratoDepth: 0.012,
    },
    script: `// Expressive diatonic harmonica blues phrase with breath-pressure pitch bend (0..4.0 s)
const tCycle = api.getTime() % 12.0;
const st = api.state || (api.state = {});
if (tCycle < 3.8) {
  const notes = [
    [0.0, 0.7, 523.25, 2.2],  // C5 blow
    [0.75, 1.5, 587.33, 2.5], // D5 draw
    [1.55, 2.4, 587.33, 5.6], // D5 draw-bend (high breath pressure bends pitch down ~1 semitone!)
    [2.45, 3.1, 659.25, 2.4], // E5 blow
    [3.15, 3.75, 783.99, 2.6], // G5 blow
  ];
  let breath = 0;
  let hz = 523.25;
  for (let i = 0; i < notes.length; i++) {
    if (tCycle >= notes[i][0] && tCycle < notes[i][1]) {
      hz = notes[i][2];
      breath = notes[i][3];
      break;
    }
  }
  st.embouchureHz = hz;
  st.breathKPa = breath;
} else {
  st.breathKPa = 0;
}
`,
    joints: [],
    geoms: [
      // Pearwood comb block with 5 real CSG-carved air channels
      { name: 'harmonica_comb', type: 'box', size: [0.054, 0.014, 0.0055], pos: [0, 0, 0], rgba: [0.46, 0.25, 0.12, 1] },
      ...harmonicaChambers,
      // Top & bottom milled brass reed plates + free-reed tongue strips
      { name: 'brass_reed_plate_top', type: 'box', size: [0.052, 0.013, 0.0010], pos: [0, 0, 0.0065], rgba: [0.88, 0.72, 0.26, 1], role: 'visual' },
      { name: 'brass_reed_plate_bot', type: 'box', size: [0.052, 0.013, 0.0010], pos: [0, 0, -0.0065], rgba: [0.88, 0.72, 0.26, 1], role: 'visual' },
      // Chrome-plated acoustic cover plates
      { name: 'chrome_cover_top', type: 'box', size: [0.050, 0.012, 0.0022], pos: [0, 0.001, 0.0096], rgba: [0.86, 0.89, 0.93, 1], role: 'visual' },
      { name: 'chrome_cover_bot', type: 'box', size: [0.050, 0.012, 0.0022], pos: [0, 0.001, -0.0096], rgba: [0.86, 0.89, 0.93, 1], role: 'visual' },
    ],
    children: [],
  };

  // 2. Conical Grenadilla Oboe (Double Reed) — middle cradle (y = 0.0 m)
  const oboe: SceneNode = {
    id: 'conical_oboe',
    name: 'Conical Grenadilla Oboe (Double Reed)',
    type: 'body',
    pos: [0, 0.0, 0.072],
    deformMaterial: 'hardwood',
    csgEnabled: true,
    collision: 'hull',
    windInstrument: {
      exciter: 'double_reed',
      breathKPa: 0,
      embouchureHz: 440,
      doubleReedNasality: 1.15,
      reedStiffness: 1.1,
      toneholeJoints: oboeHoleStations.map((h) => ({
        jointName: `oboe_key_${h.idx}`,
        axialFraction: +h.frac.toFixed(4),
        diameterMm: h.diaMm,
      })),
    },
    script: `// Lyrical oboe melody stepping through conical-bore double-reed fingerings (4.0..7.8 s)
const tCycle = api.getTime() % 12.0;
const st = api.state || (api.state = {});
if (tCycle >= 4.0 && tCycle < 7.8) {
  const tLoc = tCycle - 4.0;
  const step = Math.floor(tLoc / 0.75) % 5;
  const masks = [0b0000, 0b1000, 0b1100, 0b1110, 0b1111];
  const mask = masks[step];
  const dt = tLoc - step * 0.75;
  const env = dt < 0.04 ? dt / 0.04 : dt > 0.68 ? Math.max(0, (0.75 - dt) / 0.07) : 1.0;
  st.breathKPa = 3.6 * env;
  if (mask & 1) api.applyJointForce('oboe_key_1', 1.35);
  if (mask & 2) api.applyJointForce('oboe_key_2', 1.35);
  if (mask & 4) api.applyJointForce('oboe_key_3', 1.35);
  if (mask & 8) api.applyJointForce('oboe_key_4', 1.35);
} else {
  st.breathKPa = 0;
}
`,
    joints: [],
    geoms: [
      // Real hollow conical Grenadilla wood bore (dynamic: true -> Z-up renderVertices + Y-up vertices)
      {
        name: 'oboe_conical_bore',
        type: 'mesh',
        dynamic: true,
        size: [1, 1, 1],
        vertices: oboeMesh.vertices,
        renderVertices: oboeMesh.renderVertices,
        faces: oboeMesh.faces,
        rgba: [0.13, 0.09, 0.08, 1],
      },
      // Real CSG toneholes punched through the top wall at exact key stations
      ...oboeHoleStations.map((h) => ({
        name: `oboe_hole_${h.idx}`,
        type: 'cylinder' as const,
        size: [h.diaMm / 2000, 0.016] as [number, number],
        pos: [h.x, 0, 0.014] as [number, number, number],
        csg: 'difference' as const,
        rgba: [0.06, 0.04, 0.04, 1] as [number, number, number, number],
      })),
      // Brass conical staple + cork binding + twin opposing cane double-reed blades
      { name: 'oboe_staple', type: 'cylinder', size: [0.0028, 0.022], pos: [-0.322, 0, 0], euler: [0, 90, 0], rgba: [0.88, 0.72, 0.28, 1], role: 'visual' },
      { name: 'double_reed_top', type: 'box', size: [0.014, 0.0032, 0.0005], pos: [-0.352, 0, 0.0008], rgba: [0.89, 0.76, 0.44, 1], role: 'acoustic' },
      { name: 'double_reed_bot', type: 'box', size: [0.014, 0.0032, 0.0005], pos: [-0.352, 0, -0.0008], rgba: [0.89, 0.76, 0.44, 1], role: 'acoustic' },
      // Silver keywork hinge rod
      { name: 'oboe_key_rod', type: 'capsule', fromto: [-0.005, -0.016, 0.016, 0.210, -0.016, 0.016], size: [0.0016], rgba: [0.86, 0.88, 0.94, 1], role: 'visual' },
    ],
    children: oboeHoleStations.map((h) => makeOboeKey(h.idx, h.x)),
  };

  // 3. Tenor Brass Slide Trombone (Continuous Slide Bore) — rear cradle (y = +0.20 m)
  const tromboneOuterSlide: SceneNode = {
    id: 'trombone_outer_slide',
    name: 'Trombone Outer Slide',
    type: 'body',
    pos: [0.0, 0, 0],
    deformMaterial: 'softMetal',
    joints: [
      {
        name: 'trombone_slide',
        type: 'slide',
        axis: [1, 0, 0],
        pos: [0, 0, 0],
        stiffness: 18,
        springref: 0,
        damping: 2.8,
        limited: true,
        range: [0, 0.45],
      },
    ],
    geoms: [
      {
        name: 'trombone_outer_slide_mesh',
        type: 'mesh',
        dynamic: true,
        size: [1, 1, 1],
        vertices: tromboneSlideMesh.vertices,
        renderVertices: tromboneSlideMesh.renderVertices,
        faces: tromboneSlideMesh.faces,
        mass: 0.18,
        rgba: [0.92, 0.76, 0.28, 1],
        contype: 0,
        conaffinity: 0,
      },
      // Cross-brace hand grip on the outer slide
      {
        name: 'slide_hand_brace',
        type: 'capsule',
        fromto: [0.05, -0.016, -0.028, 0.05, -0.016, 0.014],
        size: [0.0030],
        mass: 0.02,
        rgba: [0.88, 0.90, 0.94, 1],
        contype: 0,
        conaffinity: 0,
      },
    ],
    children: [],
  };

  const trombone: SceneNode = {
    id: 'slide_trombone',
    name: 'Tenor Slide Trombone (Continuous Slide)',
    type: 'body',
    pos: [-0.06, 0.20, 0.11],
    deformMaterial: 'softMetal',
    collision: 'hull',
    windInstrument: {
      exciter: 'brass_lip',
      breathKPa: 0,
      embouchureHz: 233.08,
      boreLengthM: 2.70,
      mouthRadiusM: 0.0062,
      bellRadiusM: 0.102,
      flareExponent: 2.8,
      slideJoint: {
        jointName: 'trombone_slide',
        maxExtensionM: 0.90,
        direction: 1,
        lengthMultiplier: 2,
      },
    },
    script: `// Smooth tenor trombone slide glissando (Position 1 -> Position 6 -> Position 1, 8.0..11.8 s)
const tCycle = api.getTime() % 12.0;
const st = api.state || (api.state = {});
if (tCycle >= 8.0 && tCycle < 11.8) {
  const u = (tCycle - 8.0) / 3.8;
  // Smooth bell-shaped slide sweep 0.0 -> 0.42 m -> 0.0 m
  const targetQ = 0.42 * Math.sin(Math.PI * u);
  const q = api.getJointPosition('trombone_slide');
  const qd = api.getJointVelocity('trombone_slide');
  api.applyJointForce('trombone_slide', 85 * (targetQ - q) - 10 * qd);
  // Lip embouchure tracks the descending 2nd partial cleanly during the glissando
  const lenRatio = 2.70 / (2.70 + 2 * Math.max(0, q));
  st.embouchureHz = 233.08 * lenRatio;
  const env = u < 0.05 ? u / 0.05 : u > 0.93 ? Math.max(0, (1 - u) / 0.07) : 1.0;
  st.breathKPa = 3.8 * env;
} else {
  const q = api.getJointPosition('trombone_slide');
  const qd = api.getJointVelocity('trombone_slide');
  api.applyJointForce('trombone_slide', -45 * q - 6 * qd);
  st.breathKPa = 0;
}
`,
    joints: [],
    geoms: [
      // Hollow flared brass bell & tuning bow
      {
        name: 'trombone_bell_mesh',
        type: 'mesh',
        dynamic: true,
        size: [1, 1, 1],
        vertices: tromboneBellMesh.vertices,
        renderVertices: tromboneBellMesh.renderVertices,
        faces: tromboneBellMesh.faces,
        rgba: [0.92, 0.76, 0.28, 1],
      },
      // Inner slide tubes (stationary nickel-silver stockings spanning x = -0.03..+0.44 so outer slide never detaches)
      { name: 'inner_slide_top', type: 'cylinder', size: [0.0056, 0.235], pos: [0.205, -0.016, 0.014], euler: [0, 90, 0], rgba: [0.85, 0.87, 0.92, 1], role: 'visual' },
      { name: 'inner_slide_bot', type: 'cylinder', size: [0.0056, 0.235], pos: [0.205, -0.016, -0.028], euler: [0, 90, 0], rgba: [0.85, 0.87, 0.92, 1], role: 'visual' },
      // Structural brass cross-braces connecting inner slide, gooseneck, and bell stem
      { name: 'inner_slide_brace', type: 'capsule', fromto: [-0.022, -0.016, -0.028, -0.022, -0.016, 0.014], size: [0.0028], rgba: [0.90, 0.75, 0.28, 1], role: 'visual' },
      { name: 'bell_neck_brace', type: 'capsule', fromto: [-0.03, -0.016, -0.028, -0.03, 0.078, 0.096], size: [0.0028], rgba: [0.90, 0.75, 0.28, 1], role: 'visual' },
      { name: 'tuning_bow_brace', type: 'capsule', fromto: [-0.25, 0.078, -0.028, -0.25, 0.078, 0.096], size: [0.0028], rgba: [0.90, 0.75, 0.28, 1], role: 'visual' },
      // Brass mouthpiece cup & shank seated flush into upper inner slide at x = -0.03
      { name: 'mp_cup', type: 'cylinder', size: [0.0145, 0.012], pos: [-0.068, -0.016, 0.014], euler: [0, 90, 0], rgba: [0.90, 0.92, 0.96, 1], role: 'acoustic' },
      { name: 'mp_shank', type: 'cylinder', size: [0.0062, 0.018], pos: [-0.045, -0.016, 0.014], euler: [0, 90, 0], rgba: [0.90, 0.92, 0.96, 1], role: 'acoustic' },
    ],
    children: [tromboneOuterSlide],
  };

  // Walnut display base
  const stand: SceneNode = {
    id: 'wind_trio_stand',
    name: 'Walnut Instrument Stand',
    type: 'body',
    pos: [0, 0, 0],
    deformMaterial: 'hardwood',
    joints: [],
    geoms: [
      { name: 'stand_base', type: 'box', size: [0.40, 0.28, 0.012], pos: [0, 0.01, 0.012], rgba: [0.30, 0.18, 0.10, 1] },
    ],
    children: [],
  };

  return {
    name: 'Reed & Slide Wind Trio',
    gravity: [0, 0, -9.81],
    timestep: 0.002,
    nodes: [stand, harmonica, oboe, trombone],
  };
})();

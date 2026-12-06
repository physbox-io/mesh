import { describe, it, expect, beforeEach } from 'vitest';
import * as THREE from 'three';
import { csgProgram, cutGeometry, flatFaceAt, materialSpans, surfaceUnder } from '../src/utils/csg';
import { csgSourcePaint } from '../src/utils/csgSourceColors';
import { hardwareCutGeoms } from '../src/utils/hardwareCuts';
import { PARTS_FOR_CUT, hardwarePartNode, seatFor, seatPart } from '../src/utils/hardwareParts';
import { MGN } from '../src/utils/linearParts';
import { useStore } from '../src/store/useStore';
import type { SceneGeom, SceneNode } from '../src/types/scene';

const mm = (v: number) => v / 1000;

/** Builds a closed, watertight hollow rectangular box mesh (Z-up) with floor `floorMm` and wall `wallMm`. */
function hollowBoxMesh(wMm: number, dMm: number, hMm: number, wallMm: number, floorMm: number): SceneGeom {
  const ox = mm(wMm / 2), oy = mm(dMm / 2), h = mm(hMm);
  const ix = mm(wMm / 2 - wallMm), iy = mm(dMm / 2 - wallMm), f = mm(floorMm);
  // 8 outer verts (0..7) + 8 inner cavity verts (8..15)
  const verts = [
    // Outer bottom z=0 (0..3)
    -ox, -oy, 0,   ox, -oy, 0,   ox, oy, 0,  -ox, oy, 0,
    // Outer top z=h (4..7)
    -ox, -oy, h,   ox, -oy, h,   ox, oy, h,  -ox, oy, h,
    // Inner floor z=f (8..11)
    -ix, -iy, f,   ix, -iy, f,   ix, iy, f,  -ix, iy, f,
    // Inner top rim z=h (12..15)
    -ix, -iy, h,   ix, -iy, h,   ix, iy, h,  -ix, iy, h,
  ];
  const faces: number[] = [];
  const quad = (a: number, b: number, c: number, d: number) => { faces.push(a, b, c, a, c, d); };
  // Outer bottom (-Z)
  quad(0, 3, 2, 1);
  // Outer 4 sides
  quad(0, 1, 5, 4);
  quad(1, 2, 6, 5);
  quad(2, 3, 7, 6);
  quad(3, 0, 4, 7);
  // Top rim (+Z, rectangular annulus of 4 quads)
  quad(4, 5, 13, 12);
  quad(5, 6, 14, 13);
  quad(6, 7, 15, 14);
  quad(7, 4, 12, 15);
  // Inner cavity 4 walls (facing inward)
  quad(12, 13, 9, 8);
  quad(13, 14, 10, 9);
  quad(14, 15, 11, 10);
  quad(15, 12, 8, 11);
  // Inner floor (+Z)
  quad(8, 9, 10, 11);
  return { name: 'hollow_box', type: 'mesh', size: [1], renderVertices: verts, faces, rgba: [0.2, 0.22, 0.26, 1] };
}

/** Builds a closed box mesh [x0..x1, y0..y1, z0..z1] (Z-up) whose bottom face diagonal passes through its exact XY centre. */
function boxMesh(x0: number, x1: number, y0: number, y1: number, z0: number, z1: number, csg?: 'difference'): SceneGeom {
  const verts = [
    x0, y0, z0,  x1, y0, z0,  x1, y1, z0,  x0, y1, z0,
    x0, y0, z1,  x1, y0, z1,  x1, y1, z1,  x0, y1, z1,
  ];
  const faces = [
    0, 3, 2, 0, 2, 1, // bottom (diagonal 0-2 passes through exact centre!)
    4, 5, 6, 4, 6, 7, // top (diagonal 4-6 passes through exact centre!)
    0, 1, 5, 0, 5, 4,
    1, 2, 6, 1, 6, 5,
    2, 3, 7, 2, 7, 6,
    3, 0, 4, 3, 4, 7,
  ];
  return { name: csg ? 'cavity' : 'solid', type: 'mesh', size: [1], renderVertices: verts, faces, ...(csg ? { csg } : {}) };
}

describe('Hardware dogfooding regression fixes', () => {
  beforeEach(() => {
    useStore.setState({ sceneGraph: { name: 'test', nodes: [] } });
  });

  it('places insert_boss bore at the top of the raised boss even after a cavity subtraction', () => {
    const node: SceneNode = {
      id: 'enclosure',
      name: 'Enclosure',
      type: 'body',
      pos: [0, 0, 0],
      csgEnabled: true,
      geoms: [
        { name: 'outer', type: 'box', size: [mm(55), mm(40), mm(17)], pos: [0, 0, mm(17)], rgba: [0.2, 0.2, 0.2, 1] },
        { name: 'cavity', type: 'box', size: [mm(48), mm(33), mm(17)], pos: [0, 0, mm(20.5)], csg: 'difference' },
      ],
      joints: [],
      children: [],
    };
    const pieces = hardwareCutGeoms({
      group: 'insert_boss1', kind: 'insert_boss', size: 'M3', bore: 'insert',
      at: [mm(26), mm(17), mm(3.5)], normal: [0, 0, 1],
    }, node.id, node);
    expect(pieces.length).toBe(2);
    for (const piece of pieces) {
      node.geoms.push(piece);
      const derived = cutGeometry(node, piece);
      expect(derived).not.toBeNull();
      Object.assign(piece, derived);
    }
    const [boss, bore] = pieces;
    // M3 insert depth is 5.7 mm; floor is at z = 3.5 mm -> boss top is at z = 9.2 mm.
    const bossTopZ = (boss.pos![2] + boss.size![1]) * 1000;
    const boreBottomZ = (bore.pos![2] - bore.size![1]) * 1000;
    const boreTopZ = (bore.pos![2] + bore.size![1]) * 1000;
    expect(bossTopZ).toBeCloseTo(9.2, 1);
    // Bore must enter at the top of the raised boss (z = 9.2) and stop at z = 3.5, NOT punch through z = 0!
    expect(boreTopZ).toBeGreaterThan(9.2);
    expect(boreBottomZ).toBeCloseTo(3.5, 1);
    // Generated OpenSCAD must fold sequentially so `cavity` does not erase `boss`:
    // outer - cavity wrapped in union() with boss, then bore subtracted.
    const scad = csgProgram(node);
    expect(scad).toBeTruthy();
    const diffIdx = scad!.indexOf('difference()');
    const unionIdx = scad!.indexOf('union()');
    const innerDiffIdx = scad!.indexOf('difference()', unionIdx);
    expect(diffIdx).toBeGreaterThanOrEqual(0);
    expect(unionIdx).toBeGreaterThan(diffIdx);
    expect(innerDiffIdx).toBeGreaterThan(unionIdx);
  });

  it('deduplicates coincident ray-edge hits in materialSpans so inserts land on internal standoffs after difference combine', () => {
    // Solid box 0..34 mm minus a cavity mesh covering 11..36 mm whose diagonal passes through (0, 0).
    const node: SceneNode = {
      id: 'base',
      name: 'Base',
      type: 'body',
      pos: [0, 0, 0],
      csgEnabled: true,
      geoms: [
        boxMesh(mm(-55), mm(55), mm(-40), mm(40), 0, mm(34)),
        boxMesh(mm(-45), mm(45), mm(-30), mm(30), mm(11), mm(36), 'difference'),
      ],
      joints: [],
      children: [],
    };
    // Probe directly at (0, 0, 11 mm), which hits the exact diagonal shared by two triangles of the cavity mesh.
    const under = surfaceUnder(node, [0, 0, mm(11)], [0, 0, 1]);
    expect(under).not.toBeNull();
    expect(under!.entry[2] * 1000).toBeCloseTo(11, 2);
    expect(under!.thickness * 1000).toBeCloseTo(11, 2);
    const spans = materialSpans(node, [0, 0, mm(100)], [0, 0, -1]);
    expect(spans.length).toBe(1);
    expect((mm(100) - spans[0][0]) * 1000).toBeCloseTo(11, 2);
  });

  it('seats an M3 hex nut directly into a nut_slot cut with flats aligned to the slot walls', () => {
    expect(PARTS_FOR_CUT.nut_slot).toContain('nut');
    const host: SceneNode = {
      id: 'sled',
      name: 'Sled',
      type: 'body',
      pos: [0, 0, 0],
      csgEnabled: true,
      geoms: [
        { name: 'sled_box', type: 'box', size: [mm(26), mm(26), mm(5)], pos: [0, 0, mm(5)], rgba: [0.2, 0.4, 0.7, 1] },
      ],
      joints: [],
      children: [],
    };
    const pieces = hardwareCutGeoms({
      group: 'nut_slot1', kind: 'nut_slot', size: 'M3',
      at: [mm(14), mm(19), mm(10)], normal: [0, 0, 1],
    }, host.id, host);
    for (const piece of pieces) {
      host.geoms.push(piece);
      Object.assign(piece, cutGeometry(host, piece));
    }
    const slot = host.geoms.find((g) => g.hardware?.part === 'slot')!;
    const seat = seatFor(host, 'nut_slot1', 'nut');
    expect(seat).not.toBeNull();
    expect(seat!.part).toEqual({ kind: 'nut', size: 'M3' });
    // Nut centre must match the slot's cutAt centre
    expect(seat!.pos[0]).toBeCloseTo(slot.cutAt![0], 5);
    expect(seat!.pos[1]).toBeCloseTo(slot.cutAt![1], 5);
    expect(seat!.pos[2]).toBeCloseTo(slot.cutAt![2], 5);
    // Nut +Z axis must align with bolt normal [0,0,1], and +X (corner) with slot entry dir
    const q = new THREE.Quaternion(seat!.quat[1], seat!.quat[2], seat!.quat[3], seat!.quat[0]);
    const nutZ = new THREE.Vector3(0, 0, 1).applyQuaternion(q);
    const nutX = new THREE.Vector3(1, 0, 0).applyQuaternion(q);
    const dir = new THREE.Vector3(...(slot.cutNormal as [number, number, number])).normalize();
    expect(nutZ.dot(new THREE.Vector3(0, 0, 1))).toBeCloseTo(1, 5);
    expect(nutX.dot(dir)).toBeCloseTo(1, 5);
    // Seating disables contacts
    const nut = hardwarePartNode({ kind: 'nut', size: 'M3' }, 'nut_1');
    host.children.push(nut);
    expect(seatPart(nut, host, 'nut_slot1')).toBe(true);
    expect(nut.geoms[0].contype).toBe(0);
    expect(nut.geoms[0].conaffinity).toBe(0);
  });

  it('welds a tnut mounted into an extrusion and quiets mounted fastener/tnut contacts', () => {
    const ext = hardwarePartNode({ kind: 'extrusion', size: '2020', lengthMm: 200 }, 'ext_main');
    const wood: SceneNode = {
      id: 'panel', name: 'Panel', type: 'body', pos: [0, 0, 0],
      geoms: [{ name: 'p', type: 'box', size: [0.05, 0.05, 0.006] }],
      joints: [], children: [],
    };
    useStore.setState({ sceneGraph: { name: 'test', nodes: [ext, wood] } });

    const tnutId = useStore.getState().addHardwarePart('tnut', [0, -0.01, 0.01], 'ext_main', { exact: true, mount: true });
    expect(tnutId).toBeTruthy();
    const tnutNode = useStore.getState().sceneGraph.nodes.find((n) => n.id === tnutId)!;
    expect(tnutNode.weldTargetId).toBe('ext_main');
    expect(tnutNode.weldRigid).toBe(true);
    expect(tnutNode.geoms.filter((g) => g.role !== 'visual').every((g) => g.contype === 0 && g.conaffinity === 0)).toBe(true);

    const wsId = useStore.getState().addHardwarePart('wood_screw', [0, 0, 0.006], 'panel', { exact: true, mount: true });
    expect(wsId).toBeTruthy();
    const wsNode = useStore.getState().sceneGraph.nodes.find((n) => n.id === wsId)!;
    expect(wsNode.weldTargetId).toBe('panel');
    expect(wsNode.weldRigid).toBe(true);
    expect(wsNode.geoms.filter((g) => g.role !== 'visual').every((g) => g.contype === 0 && g.conaffinity === 0)).toBe(true);
  });

  it('does not inject spurious grey paint when an additive hardware geom omits rgba', () => {
    const bodyRgba = [0.29, 0.39, 0.47, 1];
    const base: SceneGeom = { name: 'cover', type: 'box', size: [0.037, 0.036, 0.002], rgba: bodyRgba };
    const hook: SceneGeom = { name: 'cover_snap_hook1_hook', type: 'box', size: [0.002, 0.004, 0.005], csg: 'union' };
    const zup = new Float32Array([0, 0, 0, 0.01, 0, 0, 0, 0.01, 0]);
    const faces = new Uint32Array([0, 1, 2]);
    expect(csgSourcePaint([base, hook], zup, faces, bodyRgba)).toBeUndefined();
  });

  it('recognizes a hollowed rectangular mesh box rim for seal_cord grooves', () => {
    const host: SceneNode = {
      id: 'hollow_enclosure',
      name: 'Hollow Enclosure',
      type: 'body',
      pos: [0, 0, 0],
      geoms: [hollowBoxMesh(110, 80, 34, 8, 3.5)],
      joints: [],
      children: [],
    };
    const face = flatFaceAt(host, [mm(51), 0, mm(40)], [0, 0, -1]);
    expect(face).not.toBeNull();
    expect(face!.shape).toBe('box');
    expect(face!.holeRect).toBeDefined();
    const pieces = hardwareCutGeoms({
      group: 'seal_cord1', kind: 'seal_cord', size: '2',
      at: [mm(51), 0, mm(34)], normal: [0, 0, 1],
    }, host.id, host);
    expect(pieces.length).toBe(1);
    expect(pieces[0].cutOutline?.length).toBeGreaterThan(8);
  });

  it('places MGN-H carriage tap holes at exact HIWIN datasheet spacing', () => {
    expect(MGN.MGN12.taps).toEqual([20, 20]);
    const rail = hardwarePartNode({ kind: 'mgn_rail', size: 'MGN12', lengthMm: 150 }, 'mgn12_test');
    const carriage = rail.children.find((c) => c.hardwarePart?.piece === 'carriage')!;
    const taps = carriage.geoms.filter((g) => g.name.includes('_tap'));
    expect(taps.length).toBe(4);
    const xs = taps.map((g) => Math.round(Math.abs(g.pos![0] * 1000) * 10) / 10);
    const ys = taps.map((g) => Math.round(Math.abs(g.pos![1] * 1000) * 10) / 10);
    expect(xs).toEqual([10, 10, 10, 10]);
    expect(ys).toEqual([10, 10, 10, 10]);
  });
});

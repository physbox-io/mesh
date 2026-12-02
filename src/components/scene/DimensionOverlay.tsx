/**
 * The Dims overlay: a drawing's dimensions on the parts, in Top, Front and Side.
 *
 * What to measure comes from utils/viewDimensions, run on the parts AS DRAWN:
 * every transform, boolean and MuJoCo pose already applied, the same reasoning
 * as measureScene. This file gathers those triangles, each part's own axes
 * (the frame of its biggest piece) and its exact round pieces, and draws the
 * result the way a drawing does — thin extension lines out from the part, a
 * dimension line with an arrowhead at each end, the figure in mm on it. A part
 * turned or tilted in the view is dimensioned along its own edges, so a
 * figure can sit on a slanted or foreshortened line; it is the true size.
 *
 * Where each part sits is drawn too, in a second colour: its origin from its
 * parent's, across and up the sheet.
 *
 * Drawn only while the camera is square to the view: orbit off it and the
 * figures would sit on a sheet nobody is looking at, so they go until you come
 * back. Sizes are in screen pixels (an orthographic view's scale is its zoom),
 * so the rows and arrows stay the same size as you zoom.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import * as THREE from 'three';
import { useStore } from '../../store/useStore';
import { isDrawingView, SQUARE_TO_VIEW, VIEW_AXES, type DrawingView } from '../../utils/cameraViews';
import {
  bodyViewDimensions, locationDimensions, type BodyDimensions, type BodyMesh, type LocationDim,
} from '../../utils/viewDimensions';
import {
  bodyOf, hasNonZeroScale, isIgnoredSceneObject, isMeshMaterialVisible,
} from '../../utils/measureScene';
import { setLiveDimensions, type LiveDimension } from '../../utils/liveDimensions';
import { bestSectionAt, sectionOf, sectionPlane } from '../../utils/sectionSlice';
import { loadSectionMerge, sectionMerge } from '../../utils/sectionMerge';
import { useSection, type DrawnCut } from '../../store/sectionStore';
import type { SceneNode } from '../../types/scene';
import { findNodeById, isNodeRotationBaked } from '../../utils/sceneTree';
import type { DataMirror, ModelMirror, MujocoShim } from '../../types/sceneLayer';

const COLOUR = '#d97706';
/** Where a part sits, as against what it is. */
const LOCATION_COLOUR = '#0891b2';
/** How far out each row sits from the part, in pixels. */
const ROW_PX = [0, 22, 46];
/** The gap between the part and an extension line, and how far it runs past the dimension line. */
const GAP_PX = 3;
const OVERSHOOT_PX = 4;
const ARROW_LONG_PX = 9;
const ARROW_HALF_PX = 3;
/** The diameter leader: how far past the rim it runs, and its shoulder. */
const LEADER_PX = 26;
const SHOULDER_PX = 10;
/** An angle's arc, and how far its two lines run past it. */
const ARC_PX = 34;
const ARC_OVERRUN_PX = 12;
/** The arms of the cross that marks a part's origin. */
const MARK_PX = 5;
/** How often the drawn scene is checked for change. */
const POLL_MS = 250;
/** Bigger than this is the floor or the sky, not a part. */
const MAX_PART_M = 10;
/** With nothing selected and more parts than this, where each sits is left out: it would be a web of lines. */
const MAX_LOCATIONS = 12;

type Vec3 = [number, number, number];

export interface DrawnPiece { id: string; geometry: THREE.BufferGeometry; matrix: THREE.Matrix4 }

/** Three's Y-up scene frame and the document's Z-up, both ways. */
const toDoc = (v: THREE.Vector3): Vec3 => [v.x, -v.z, v.y];
const toThree = (v: ArrayLike<number>) => new THREE.Vector3(v[0], v[2], -v[1]);

const evenScale = (matrix: THREE.Matrix4) => {
  const scale = new THREE.Vector3().setFromMatrixScale(matrix);
  const valid = Number.isFinite(scale.x) && Number.isFinite(scale.y) && Number.isFinite(scale.z) && scale.x > 1e-9;
  return {
    scale,
    even: valid && Math.abs(scale.x - scale.y) <= 1e-3 * scale.x && Math.abs(scale.x - scale.z) <= 1e-3 * scale.x,
  };
};

/**
 * The sphere a piece is, exactly, when it is a whole sphere drawn at an even
 * scale: centre in the document frame and radius in metres. An ellipsoid is a
 * unit sphere scaled unevenly, and is not one.
 */
function sphereOf({ geometry, matrix }: DrawnPiece): { centre: Vec3; radius: number } | null {
  if (geometry.type !== 'SphereGeometry') return null;
  const p = (geometry as THREE.SphereGeometry).parameters;
  if (Math.abs(p.phiLength - Math.PI * 2) > 1e-6 || Math.abs(p.thetaLength - Math.PI) > 1e-6) return null;
  const { scale, even } = evenScale(matrix);
  if (!even || !(p.radius > 0)) return null;
  return { centre: toDoc(new THREE.Vector3().setFromMatrixPosition(matrix)), radius: p.radius * scale.x };
}

/** The rod a capsule is: the ends of its straight part, and its radius. */
function rodOf({ geometry, matrix }: DrawnPiece): { a: Vec3; b: Vec3; radius: number } | null {
  if (geometry.type !== 'CapsuleGeometry') return null;
  const p = (geometry as THREE.CapsuleGeometry).parameters as { radius: number; height?: number; length?: number };
  const { scale, even } = evenScale(matrix);
  if (!even || !(p.radius > 0)) return null;
  const h = p.height ?? p.length ?? 0;
  return {
    a: toDoc(new THREE.Vector3(0, -h / 2, 0).applyMatrix4(matrix)),
    b: toDoc(new THREE.Vector3(0, h / 2, 0).applyMatrix4(matrix)),
    radius: p.radius * scale.x,
  };
}

/**
 * A part's own axes: those of its biggest piece that is not a sphere, when all
 * of its non-sphere pieces share those axes. A tilted part has one frame its
 * edges run along; a curve or gear built from segments turned against one
 * another has no single piece's frame, and is measured on the sheet's axes.
 */
// eslint-disable-next-line react-refresh/only-export-components
export function frameOf(pieces: DrawnPiece[]): [Vec3, Vec3, Vec3] | undefined {
  let best: DrawnPiece | null = null;
  let bestSize = -1;
  const size = new THREE.Vector3();
  const pieceAxes = (piece: DrawnPiece): [Vec3, Vec3, Vec3] | null => {
    const e = piece.matrix.elements;
    const axis = (i: number): Vec3 | null => {
      const x = e[i * 4], y = e[i * 4 + 1], z = e[i * 4 + 2];
      const len = Math.hypot(x, y, z);
      if (!(len > 1e-9) || !Number.isFinite(len)) return null;
      return toDoc(new THREE.Vector3(x / len, y / len, z / len));
    };
    const a0 = axis(0), a1 = axis(1), a2 = axis(2);
    if (!a0 || !a1 || !a2) return null;
    // Reject sheared matrices whose basis vectors are not mutually orthogonal.
    if (Math.abs(dot(a0, a1)) > 1e-3 || Math.abs(dot(a0, a2)) > 1e-3 || Math.abs(dot(a1, a2)) > 1e-3) return null;
    return [a0, a1, a2];
  };
  const nonSphere: { piece: DrawnPiece; axes: [Vec3, Vec3, Vec3] }[] = [];
  for (const piece of pieces) {
    // A true sphere's axes say nothing; an ellipsoid (a sphere scaled unevenly) has its own.
    if (sphereOf(piece)) continue;
    const axes = pieceAxes(piece);
    if (!axes) return undefined;
    nonSphere.push({ piece, axes });
    if (!piece.geometry.boundingBox) piece.geometry.computeBoundingBox();
    const bb = piece.geometry.boundingBox;
    if (!bb || bb.isEmpty()) continue;
    bb.getSize(size).multiply(new THREE.Vector3().setFromMatrixScale(piece.matrix));
    const across = size.length();
    if (Number.isFinite(across) && across > bestSize) { best = piece; bestSize = across; }
  }
  if (!best) return undefined;
  const candidate = nonSphere.find((x) => x.piece === best)!.axes;
  for (const { piece, axes } of nonSphere) {
    if (piece === best) continue;
    for (const a of axes) {
      const match = Math.max(
        Math.abs(dot(a, candidate[0])),
        Math.abs(dot(a, candidate[1])),
        Math.abs(dot(a, candidate[2])),
      );
      if (match < 0.999) return undefined;
    }
  }
  return candidate;
}

/**
 * A body's own axes, accounting for baked rotations on all-mesh bodies.
 * `rotateMeshGeomsAbsolute` bakes `node.euler` (Z * Y * X in Z-up doc space)
 * into mesh vertices so `matrixWorld` is identity; composing that rotation
 * restores the part's true local axes so rotated meshes are not measured as
 * world-AABB diagonals.
 */
// eslint-disable-next-line react-refresh/only-export-components
export function nodeFrameOf(pieces: DrawnPiece[], node: SceneNode | null | undefined): [Vec3, Vec3, Vec3] | undefined {
  const base = frameOf(pieces);
  if (!base || !node || !isNodeRotationBaked(node) || !node.euler) return base;
  const [rx, ry, rz] = node.euler;
  if (!(Math.abs(rx) > 1e-6 || Math.abs(ry) > 1e-6 || Math.abs(rz) > 1e-6)) return base;
  const deg = Math.PI / 180;
  const rotZup = new THREE.Matrix4().multiplyMatrices(
    new THREE.Matrix4().makeRotationZ(rz * deg),
    new THREE.Matrix4().multiplyMatrices(
      new THREE.Matrix4().makeRotationY(ry * deg),
      new THREE.Matrix4().makeRotationX(rx * deg),
    ),
  );
  const re = rotZup.elements;
  // Dynamic mesh geoms sit inside the Z-up→Y-up group, so their matrixWorld
  // columns are already doc (X, Y, Z). Static mesh geoms sit outside it with
  // Y-up vertices, so their columns are Three (X, Y=docZ, Z=-docY).
  const isDynamic = (node.geoms ?? []).some((g) => g.type === 'mesh' && g.dynamic);
  const bx: Vec3 = base[0];
  const by: Vec3 = isDynamic ? base[1] : [-base[2][0], -base[2][1], -base[2][2]];
  const bz: Vec3 = isDynamic ? base[2] : base[1];
  const col = (j: number): Vec3 => {
    const c0 = re[j * 4], c1 = re[j * 4 + 1], c2 = re[j * 4 + 2];
    return unit([
      bx[0] * c0 + by[0] * c1 + bz[0] * c2,
      bx[1] * c0 + by[1] * c1 + bz[1] * c2,
      bx[2] * c0 + by[2] * c1 + bz[2] * c2,
    ]);
  };
  return [col(0), col(1), col(2)];
}

/**
 * The meshes that make up each body as drawn, and a signature per body that
 * changes when any of them moves or is rebuilt. Cheap: nothing is copied, so
 * it can be asked a few times a second.
 *
 * Only visible shadow-casting meshes with visible materials and non-zero scale:
 * that is the part's own surface, leaving out hidden/zero-alpha proxy geoms,
 * zero-scale uncompiled StaticBoxInstances slots, background scenery, the
 * inside wall of a hollow mesh, the DFM heat map, a brush cursor, and cut ghosts.
 */
// eslint-disable-next-line react-refresh/only-export-components
export function drawnPieces(root: THREE.Object3D, only: Set<string> | null): Map<string, { pieces: DrawnPiece[]; signature: string }> {
  const out = new Map<string, { pieces: DrawnPiece[]; signature: string }>();
  const push = (id: string, geometry: THREE.BufferGeometry, matrix: THREE.Matrix4) => {
    let entry = out.get(id);
    if (!entry) out.set(id, (entry = { pieces: [], signature: '' }));
    entry.pieces.push({ id, geometry, matrix });
    const posVer = (geometry.getAttribute('position') as THREE.BufferAttribute | undefined)?.version ?? 0;
    const idxVer = geometry.index?.version ?? 0;
    entry.signature += `${geometry.uuid}:${posVer}:${idxVer}:${matrix.elements.map((e) => e.toFixed(6)).join(',')};`;
  };
  root.traverseVisible((object) => {
    const mesh = object as THREE.Mesh;
    if (!mesh.isMesh || !mesh.geometry || !mesh.castShadow) return;
    if (!isMeshMaterialVisible(mesh) || isIgnoredSceneObject(mesh)) return;
    const instanced = mesh as unknown as THREE.InstancedMesh;
    if (instanced.isInstancedMesh) {
      // Static boxes, one instance each; see measureScene's instancedCandidates.
      const ids = (instanced.userData?.nodeIds ?? []) as string[];
      for (let i = 0; i < instanced.count; i++) {
        const id = ids[i];
        if (!id || (only && !only.has(id))) continue;
        const m = new THREE.Matrix4();
        instanced.getMatrixAt(i, m);
        m.premultiply(instanced.matrixWorld);
        if (!hasNonZeroScale(m)) continue;
        push(id, instanced.geometry, m);
      }
      return;
    }
    const id = bodyOf(mesh);
    if (!id || (only && !only.has(id))) return;
    if (!hasNonZeroScale(mesh.matrixWorld)) return;
    push(id, mesh.geometry, mesh.matrixWorld.clone());
  });
  return out;
}

/** One body's triangles, world space, document frame (Z-up), with its frame, exact rounds and gear data. */
// eslint-disable-next-line react-refresh/only-export-components
export function bodyMesh(
  id: string,
  pieces: DrawnPiece[],
  toothForm?: BodyMesh['toothForm'],
  node?: SceneNode | null,
): BodyMesh {
  const positions: number[] = [];
  const faces: number[] = [];
  const p = new THREE.Vector3();
  for (const { geometry, matrix } of pieces) {
    const position = geometry.getAttribute('position');
    if (!position) continue;
    const base = positions.length / 3;
    const mirrored = matrix.determinant() < 0;
    for (let i = 0; i < position.count; i++) {
      p.fromBufferAttribute(position, i).applyMatrix4(matrix);
      positions.push(...toDoc(p));
    }
    const index = geometry.index;
    if (index) {
      for (let i = 0; i + 2 < index.count; i += 3) {
        const a = base + index.getX(i);
        const b = base + index.getX(i + 1);
        const c = base + index.getX(i + 2);
        if (mirrored) faces.push(a, c, b);
        else faces.push(a, b, c);
      }
    } else {
      for (let i = 0; i + 2 < position.count; i += 3) {
        if (mirrored) faces.push(base + i, base + i + 2, base + i + 1);
        else faces.push(base + i, base + i + 1, base + i + 2);
      }
    }
  }
  const spheres = pieces.map(sphereOf).filter((x): x is NonNullable<typeof x> => x !== null);
  const rods = pieces.map(rodOf).filter((x): x is NonNullable<typeof x> => x !== null);
  const frame = node !== undefined ? nodeFrameOf(pieces, node) : frameOf(pieces);
  return { id, positions, faces, spheres, rods, frame, ...(toothForm ? { toothForm } : {}) };
}

type Mirrors = { model: ModelMirror | null; data: DataMirror | null; mujoco: MujocoShim | null };

/**
 * A body's pose in MuJoCo, where a simulated body actually is: its origin and
 * its rotation (row-major), or null for a body MuJoCo does not know.
 */
// eslint-disable-next-line react-refresh/only-export-components
export function mjPose(node: SceneNode, { model, data, mujoco }: Mirrors): { at: Vec3; r: (i: number, j: number) => number } | null {
  if (!model || !data || !mujoco) return null;
  try {
    let b = node.name ? mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_BODY.value, node.name) : -1;
    if (b < 0 && node.id && node.id !== node.name) {
      b = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_BODY.value, node.id);
    }
    if (b < 0) return null;
    const x = data.xpos[b * 3], y = data.xpos[b * 3 + 1], z = data.xpos[b * 3 + 2];
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
    return {
      at: [x, y, z],
      r: (i, j) => data.xmat[b * 9 + i * 3 + j],
    };
  } catch {
    return null;
  }
}

/** A toothed body's gear data and the frame it is stated in: the body's own, as it now stands. */
// eslint-disable-next-line react-refresh/only-export-components
export function toothFormOf(id: string, node?: SceneNode | null, mirrorsOverride?: Mirrors): BodyMesh['toothForm'] {
  const resolvedNode = node !== undefined ? node : findNodeById(useStore.getState().sceneGraph.nodes, id);
  if (!resolvedNode?.toothForm) return undefined;
  const pose = mjPose(resolvedNode, mirrorsOverride ?? (useStore.getState() as unknown as Mirrors));
  if (!pose) return undefined;
  const column = (j: number): Vec3 => [pose.r(0, j), pose.r(1, j), pose.r(2, j)];
  return { form: resolvedNode.toothForm, origin: pose.at, axes: [column(0), column(1), column(2)] };
}

/**
 * Each drawn part's origin and the origin it is located from — its parent
 * body's, or the world's — from MuJoCo, where a simulated body actually is.
 * A part MuJoCo does not know is left out.
 */
// eslint-disable-next-line react-refresh/only-export-components
export function locationLinks(
  ids: Iterable<string>,
  nodes: SceneNode[],
  mirrorsOverride?: Mirrors,
): { id: string; parent: string | null; from: Vec3; to: Vec3 }[] {
  const mirrors = mirrorsOverride ?? (useStore.getState() as unknown as Mirrors);
  if (!mirrors.model || !mirrors.data || !mirrors.mujoco) return [];
  const parentOf = new Map<string, SceneNode | null>();
  const byId = new Map<string, SceneNode>();
  const walk = (list: SceneNode[] | undefined, parent: SceneNode | null) => {
    for (const node of list ?? []) {
      byId.set(node.id, node);
      parentOf.set(node.id, parent);
      // Pulley ropes and cloth emit <frame>, not <body>, in MJCF: their
      // children hang off whatever rigid body they hang off.
      walk(node.children, node.isPulleyRope || node.cloth ? parent : node);
    }
  };
  walk(nodes, null);
  const origin = (node: SceneNode): Vec3 | null => {
    const pose = mjPose(node, mirrors);
    if (!pose) return null;
    const { at, r } = pose;
    // A lattice body's own origin is the middle of its mesh, which moves with
    // every edit and means nothing to the person drawing it. Where it sits is
    // where its grid's origin is: the body's position less the offset baked
    // into the mesh, turned by the body. Unmoved, that is the world origin,
    // and there is nothing to dimension.
    const offset = node.isLattice ? node.latticeOrigin : undefined;
    if (offset) {
      const o = [offset[0] ?? 0, offset[1] ?? 0, offset[2] ?? 0];
      return [0, 1, 2].map((i) => at[i] - (r(i, 0) * o[0] + r(i, 1) * o[1] + r(i, 2) * o[2])) as Vec3;
    }
    return at;
  };
  const out: { id: string; parent: string | null; from: Vec3; to: Vec3 }[] = [];
  for (const id of ids) {
    const node = byId.get(id);
    if (!node) continue;
    const to = origin(node);
    if (!to) continue;
    const parent = parentOf.get(id) ?? null;
    const from = parent ? origin(parent) : [0, 0, 0] as Vec3;
    if (!from) continue;
    out.push({ id, parent: parent?.id ?? null, from, to });
  }
  return out;
}

interface Drawing {
  lines: Float32Array;
  arrows: Float32Array;
  locationLines: Float32Array;
  locationArrows: Float32Array;
  labels: { key: string; at: THREE.Vector3; text: string; anchor: 'centre' | 'left' | 'right'; location: boolean }[];
}

/** Which way each successive ⌀ leader on a part runs, so concentric circles do not share one. */
const LEADER_DIRECTIONS: [number, number][] = [[1, 1], [-1, 1], [1, -1], [-1, -1]].map(
  ([u, v]) => [u * Math.SQRT1_2, v * Math.SQRT1_2] as [number, number]);

const add = (a: Vec3, b: Vec3, k = 1): Vec3 => [a[0] + b[0] * k, a[1] + b[1] * k, a[2] + b[2] * k];
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (a: Vec3): Vec3 => {
  const l = Math.hypot(a[0], a[1], a[2]);
  return l > 0 ? [a[0] / l, a[1] / l, a[2] / l] : [1, 0, 0];
};

/** Lay the dimensions out on the sheet at this many metres per pixel. Works in the document frame throughout. */
// eslint-disable-next-line react-refresh/only-export-components
export function layOut(found: BodyDimensions[], locations: LocationDim[], view: DrawingView, mpp: number): Drawing {
  if (!(mpp > 0) || !Number.isFinite(mpp)) {
    return {
      lines: new Float32Array(0),
      arrows: new Float32Array(0),
      locationLines: new Float32Array(0),
      locationArrows: new Float32Array(0),
      labels: [],
    };
  }
  const { forward, right, up } = VIEW_AXES[view];
  const out = { lines: [] as number[], arrows: [] as number[], locationLines: [] as number[], locationArrows: [] as number[] };
  const labels: Drawing['labels'] = [];
  /** A direction as it shows on the sheet: its depth dropped. */
  const onSheet = (d: Vec3): Vec3 => {
    const proj = add(d, forward, -dot(d, forward));
    const l = Math.hypot(proj[0], proj[1], proj[2]);
    return l > 1e-9 ? [proj[0] / l, proj[1] / l, proj[2] / l] : right;
  };
  const line = (target: number[], a: Vec3, b: Vec3) => {
    const p = toThree(a), q = toThree(b);
    target.push(p.x, p.y, p.z, q.x, q.y, q.z);
  };
  /** An arrowhead with its tip at `tip`, pointing along `direction` as drawn. */
  const arrow = (target: number[], tip: Vec3, direction: Vec3) => {
    const d = onSheet(direction);
    const back = add(tip, d, -ARROW_LONG_PX * mpp);
    const side = cross(forward, d);
    for (const p of [tip, add(back, side, ARROW_HALF_PX * mpp), add(back, side, -ARROW_HALF_PX * mpp)]) {
      const t = toThree(p);
      target.push(t.x, t.y, t.z);
    }
  };
  /*
   * Figures already placed, as screen rectangles (pixels on the sheet). A figure
   * that would land on one moves up the sheet until it is clear: approximate
   * widths are enough to keep two numbers from printing over each other.
   */
  const placed: { x0: number; x1: number; y0: number; y1: number }[] = [];
  const label = (key: string, spot: Vec3, text: string, anchor: 'centre' | 'left' | 'right', location = false) => {
    const w = text.length * 6.5 + 8;
    const h = 14;
    const x = dot(spot, right) / mpp;
    const y0 = dot(spot, up) / mpp;
    let y = y0;
    const x0 = anchor === 'left' ? x : anchor === 'right' ? x - w : x - w / 2;
    for (let tries = 0; tries < 6; tries++) {
      const box = { x0, x1: x0 + w, y0: y - h / 2, y1: y + h / 2 };
      if (!placed.some((p) => p.x0 < box.x1 && box.x0 < p.x1 && p.y0 < box.y1 && box.y0 < p.y1)) {
        placed.push(box);
        break;
      }
      y += h + 2;
    }
    const placedAt = add(spot, up, (y - y0) * mpp);
    // Moved off its line to stay clear of another: a thin leader back to it,
    // or the figure floats with nothing to say what it measures.
    if (y !== y0) line(location ? out.locationLines : out.lines, spot, placedAt);
    labels.push({ key, at: toThree(placedAt), text, anchor, location });
  };
  /**
   * Whether this figure is already on the sheet: the same text at the same
   * place, to the pixel. Two parts can share a face line (a birdhouse's front
   * and back walls, seen from the front), and a figure drawn twice over itself
   * reads as two.
   */
  const drawn = new Set<string>();
  const already = (text: string, ...points: Vec3[]) => {
    const key = `${text}@${points.map((p) => `${Math.round(dot(p, right) / mpp)},${Math.round(dot(p, up) / mpp)}`).join(';')}`;
    if (drawn.has(key)) return true;
    drawn.add(key);
    return false;
  };

  const edgeU = found.map((b) => b.bounds.u[0]);
  const edgeV = found.map((b) => b.bounds.v[0]);
  for (let pass = 0; pass < found.length; pass++) {
    for (let i = 0; i < found.length; i++) {
      for (let j = 0; j < found.length; j++) {
        if (i === j) continue;
        const a = found[i], b = found[j];
        if (dot(a.axes.u, b.axes.u) < 0.999 || dot(a.axes.v, b.axes.v) < 0.999) continue;
        const au = a.bounds.u[1] - a.bounds.u[0], bu = b.bounds.u[1] - b.bounds.u[0];
        const av = a.bounds.v[1] - a.bounds.v[0], bv = b.bounds.v[1] - b.bounds.v[0];
        if (au < 0.4 * bu && av < 0.4 * bv) continue;
        if (a.bounds.u[0] < b.bounds.u[1] - 1e-6 && b.bounds.u[0] < a.bounds.u[1] - 1e-6 &&
            a.bounds.v[0] < b.bounds.v[1] - 1e-6 && b.bounds.v[0] < a.bounds.v[1] - 1e-6) {
          edgeU[i] = Math.min(edgeU[i], edgeU[j]);
          edgeV[i] = Math.min(edgeV[i], edgeV[j]);
        }
      }
    }
  }
  const placedLines: { u: Vec3; v: Vec3; axis: 'u' | 'v'; a: number; b: number; rowAt: number }[] = [];

  found.forEach((body, bodyIdx) => {
    const { u: U, v: V, w: W } = body.axes;
    const at = (u: number, v: number): Vec3 => add(add(add([0, 0, 0], U, u), V, v), W, body.depth);
    // A pixel along each of the part's axes, which may be drawn foreshortened.
    const fu = Math.max(0.05, Math.hypot(...add(U, forward, -dot(U, forward))));
    const fv = Math.max(0.05, Math.hypot(...add(V, forward, -dot(V, forward))));
    const pu = (n: number) => (n * mpp) / fu;
    const pv = (n: number) => (n * mpp) / fv;
    let diameterCount = 0;
    const hasChain = { u: false, v: false };
    for (const d of body.dims) if (d.kind === 'linear' && d.row === 1) hasChain[d.axis] = true;

    body.dims.forEach((d, i) => {
      const key = `${body.id}:${i}`;
      if (d.kind === 'linear') {
        const row = d.row === 2 && !hasChain[d.axis] ? 1 : d.row;
        const along = d.axis === 'u' ? U : V;
        const spanPx = ((d.b - d.a) * (d.axis === 'u' ? fu : fv)) / mpp;
        // Too short to hold its figure between the arrows: the figure goes past
        // an end — the near one when this is the first of its chain, where
        // nothing else is drawn, and otherwise the far one.
        const outside = spanPx < 34;
        const first = d.a <= (d.axis === 'u' ? body.bounds.u[0] : body.bounds.v[0]) + 1e-9;
        // (along, across) on the part's sheet, whichever way this one measures.
        const pt = d.axis === 'u' ? (s: number, t: number) => at(s, t) : (s: number, t: number) => at(t, s);
        const pa = d.axis === 'u' ? pu : pv;
        const pc = d.axis === 'u' ? pv : pu;
        const baseEdge = Math.min(d.edge, d.axis === 'u' ? edgeV[bodyIdx] : edgeU[bodyIdx]);
        let rowAt = baseEdge - pc(ROW_PX[row]);
        if (already(d.label, pt(d.a, rowAt), pt(d.b, rowAt))) return;
        const step = pc(ROW_PX[2] - ROW_PX[1]);
        const minGap = pc(18);
        for (let tries = 0; tries < 8; tries++) {
          const hit = placedLines.find((p) =>
            p.axis === d.axis && dot(p.u, U) > 0.999 && dot(p.v, V) > 0.999 &&
            d.a < p.b - 1e-6 && p.a < d.b - 1e-6 &&
            Math.abs(rowAt - p.rowAt) < minGap);
          if (!hit) break;
          rowAt = hit.rowAt - step;
        }
        placedLines.push({ u: U, v: V, axis: d.axis, a: d.a, b: d.b, rowAt });
        line(out.lines, pt(d.a, d.anchorA - pc(GAP_PX)), pt(d.a, rowAt - pc(OVERSHOOT_PX)));
        line(out.lines, pt(d.b, d.anchorB - pc(GAP_PX)), pt(d.b, rowAt - pc(OVERSHOOT_PX)));
        line(out.lines, pt(d.a, rowAt), pt(d.b, rowAt));
        arrow(out.arrows, pt(d.a, rowAt), [-along[0], -along[1], -along[2]]);
        arrow(out.arrows, pt(d.b, rowAt), along);
        const trailing = outside && !first;
        const spot = !outside ? pt((d.a + d.b) / 2, rowAt)
          : first ? pt(d.a - pa(d.axis === 'u' ? 16 : 10), rowAt)
          : pt(d.b + pa(d.axis === 'u' ? 6 : 10), rowAt);
        label(key, spot, d.label, trailing && d.axis === 'u' ? 'left' : 'centre');
      } else if (d.kind === 'diameter') {
        // Across the circle at 45°, out past the rim to a short shoulder. Each
        // further ⌀ on the part turns a quarter, so a counterbore's two circles
        // are not labelled up the same line.
        const [ku, kv] = LEADER_DIRECTIONS[diameterCount++ % LEADER_DIRECTIONS.length];
        const [cu, cv] = d.centre;
        if (already(d.label, at(cu, cv), at(cu + d.radius, cv))) return;
        const k = add(add([0, 0, 0], U, ku), V, kv);
        const near = at(cu - ku * d.radius, cv - kv * d.radius);
        const far = at(cu + ku * d.radius, cv + kv * d.radius);
        const outward = onSheet(k);
        const elbow = add(far, outward, LEADER_PX * mpp);
        const side = dot(outward, right) >= 0 ? 1 : -1;
        line(out.lines, near, elbow);
        line(out.lines, elbow, add(elbow, right, side * SHOULDER_PX * mpp));
        arrow(out.arrows, near, [-k[0], -k[1], -k[2]]);
        arrow(out.arrows, far, k);
        label(key, add(elbow, right, side * (SHOULDER_PX + 3) * mpp), d.label, side > 0 ? 'left' : 'right');
      } else if (d.kind === 'radius') {
        // A leader touching the arc at its middle from outside, arrow in, out
        // to a short shoulder.
        const [ku, kv] = d.toward;
        const [cu, cv] = d.centre;
        const tip = at(cu + ku * d.radius, cv + kv * d.radius);
        if (already(d.label, at(cu, cv), tip)) return;
        const k = add(add([0, 0, 0], U, ku), V, kv);
        const outward = onSheet(k);
        const elbow = add(tip, outward, LEADER_PX * mpp);
        const side = dot(outward, right) >= 0 ? 1 : -1;
        line(out.lines, tip, elbow);
        line(out.lines, elbow, add(elbow, right, side * SHOULDER_PX * mpp));
        arrow(out.arrows, tip, [-k[0], -k[1], -k[2]]);
        label(key, add(elbow, right, side * (SHOULDER_PX + 3) * mpp), d.label, side > 0 ? 'left' : 'right');
      } else if (d.kind === 'gear') {
        // The pitch circle, or a rack's pitch line, chain-dotted as a gear
        // drawing has it; the gear data on a leader out from it, a line each.
        // In 4 px steps: six on, one off, one on, one off — a long dash and a dot.
        const chain = (p: (t: number) => Vec3, lengthPx: number) => {
          const steps = Math.min(2000, Math.max(9, Math.round(lengthPx / 4)));
          for (let s = 0; s < steps; s++) {
            if (s % 9 !== 6 && s % 9 !== 8) line(out.lines, p(s / steps), p((s + 1) / steps));
          }
        };
        if (d.pitchCircle) {
          const { centre: [cu, cv], radius } = d.pitchCircle;
          chain((t) => at(cu + radius * Math.cos(2 * Math.PI * t), cv + radius * Math.sin(2 * Math.PI * t)), (2 * Math.PI * radius) / mpp);
        }
        if (d.pitchLine) {
          const [a, b] = [at(...d.pitchLine.a), at(...d.pitchLine.b)];
          chain((t) => add(a, add(b, a, -1), t), Math.hypot(...add(b, a, -1)) / mpp);
        }
        const [ku, kv] = d.toward;
        const tip = at(...d.anchor);
        if (already(d.label, tip)) return;
        const k = add(add([0, 0, 0], U, ku), V, kv);
        const outward = onSheet(k);
        const elbow = add(tip, outward, LEADER_PX * mpp);
        const side = dot(outward, right) >= 0 ? 1 : -1;
        line(out.lines, tip, elbow);
        line(out.lines, elbow, add(elbow, right, side * SHOULDER_PX * mpp));
        if (d.pitchCircle || d.pitchLine) arrow(out.arrows, tip, [-k[0], -k[1], -k[2]]);
        const start = add(elbow, right, side * (SHOULDER_PX + 3) * mpp);
        d.lines.forEach((text, n) => label(`${key}:${n}`, add(start, up, -n * 15 * mpp), text, side > 0 ? 'left' : 'right'));
      } else {
        // From the sheet's horizontal or vertical round to the part's long
        // axis, both drawn out from the middle of the part.
        const centre = at(...d.centre);
        if (already(d.label, centre, add(centre, d.to, mpp * 40))) return;
        const theta = Math.acos(Math.min(1, Math.max(-1, dot(d.from, d.to))));
        if (!(theta > 1e-6) || !Number.isFinite(theta)) return;
        const g = unit(add(d.to, d.from, -dot(d.to, d.from)));
        const reach = (ARC_PX + ARC_OVERRUN_PX) * mpp;
        line(out.lines, centre, add(centre, d.from, reach));
        line(out.lines, centre, add(centre, d.to, reach));
        const arcAt = (phi: number, r: number) => add(add(centre, d.from, r * Math.cos(phi)), g, r * Math.sin(phi));
        const steps = 12;
        for (let s = 0; s < steps; s++) {
          line(out.lines, arcAt((theta * s) / steps, ARC_PX * mpp), arcAt((theta * (s + 1)) / steps, ARC_PX * mpp));
        }
        label(key, arcAt(theta / 2, (ARC_PX + 16) * mpp), d.label, 'centre');
      }
    });
  });

  // Where each part sits: up from the reference origin, then across to the
  // part's. Across goes at the part's own height, inside the drawing, rather
  // than along the floor, where it ran off the sheet under the toolbar.
  for (const loc of locations) {
    const depth = 0;
    const at = (u: number, v: number): Vec3 => add(add(add([0, 0, 0], right, u), up, v), forward, depth);
    const from = at(...loc.from);
    const corner = at(loc.from[0], loc.to[1]);
    const to = at(...loc.to);
    for (const p of [from, to]) {
      line(out.locationLines, add(p, right, -MARK_PX * mpp), add(p, right, MARK_PX * mpp));
      line(out.locationLines, add(p, up, -MARK_PX * mpp), add(p, up, MARK_PX * mpp));
    }
    const leg = (a: Vec3, b: Vec3, text: string, key: string) => {
      if (already(`loc:${text}`, a, b)) return;
      const d = unit(add(b, a, -1));
      line(out.locationLines, a, b);
      arrow(out.locationArrows, a, [-d[0], -d[1], -d[2]]);
      arrow(out.locationArrows, b, d);
      // On a long leg the figure sits near the part, which is in the drawing,
      // not halfway back to an origin that may be off the sheet (on the floor
      // under the toolbar).
      const lengthPx = Math.hypot(...add(b, a, -1)) / mpp;
      label(key, lengthPx > 80 ? add(b, d, -28 * mpp) : add(a, add(b, a, -1), 0.5), text, 'centre', true);
    };
    if (loc.up) leg(from, corner, loc.up.label, `${loc.id}:up`);
    if (loc.across) leg(corner, to, loc.across.label, `${loc.id}:across`);
  }

  return {
    lines: new Float32Array(out.lines),
    arrows: new Float32Array(out.arrows),
    locationLines: new Float32Array(out.locationLines),
    locationArrows: new Float32Array(out.locationArrows),
    labels,
  };
}

/**
 * What physics_get_camera reports: every figure drawn, in the order drawn, and
 * like the sheet, each once. Two parts sharing a face line (a birdhouse's front
 * and back walls, seen from the front) give the same figure at the same place;
 * the first keeps it and names the rest in `sharedWith`.
 */
// eslint-disable-next-line react-refresh/only-export-components
export function liveList(found: BodyDimensions[], locations: LocationDim[], parents: Map<string, string | null>, view: DrawingView): LiveDimension[] {
  const { right, up } = VIEW_AXES[view];
  const out: LiveDimension[] = [];
  const seen = new Map<string, LiveDimension>();
  const keep = (key: string, entry: LiveDimension) => {
    const first = seen.get(key);
    if (first) {
      if (first.body !== entry.body && !first.sharedWith?.includes(entry.body)) {
        first.sharedWith = [...(first.sharedWith ?? []), entry.body];
      }
      return;
    }
    seen.set(key, entry);
    out.push(entry);
  };
  /** A place on the sheet, to a tenth of a millimetre. */
  const spot = (p: Vec3) => `${Math.round(dot(p, right) * 1e4)},${Math.round(dot(p, up) * 1e4)}`;
  for (const b of found) {
    const { u: U, v: V } = b.axes;
    const at = (u: number, v: number) => add(add([0, 0, 0], U, u), V, v);
    for (const d of b.dims) {
      if (d.kind === 'linear') {
        const pt = d.axis === 'u' ? (s: number) => at(s, d.edge) : (s: number) => at(d.edge, s);
        keep(`${d.kind}:${d.row}:${d.label}@${spot(pt(d.a))};${spot(pt(d.b))}`, {
          body: b.id, kind: d.kind, direction: d.axis === 'u' ? 'width' : 'height',
          row: d.row === 1 ? 'chain' : 'overall', ...(d.count ? { count: d.count } : {}), label: d.label, valueMm: d.valueMm,
        });
      } else if (d.kind === 'diameter' || d.kind === 'radius') {
        keep(`${d.kind}:${d.label}@${spot(at(...d.centre))}`,
          { body: b.id, kind: d.kind, count: d.count, ...(d.kind === 'diameter' && d.sides ? { sides: d.sides } : {}), label: d.label, valueMm: d.valueMm });
      } else if (d.kind === 'gear') {
        keep(`${d.kind}:${b.id}`, { body: b.id, kind: d.kind, label: d.label, lines: d.lines });
      } else {
        keep(`${d.kind}:${d.label}@${spot(at(...d.centre))}`,
          { body: b.id, kind: d.kind, ...(d.count ? { count: d.count } : {}), label: d.label, valueDeg: d.valueDeg });
      }
    }
  }
  for (const loc of locations) {
    const from = parents.get(loc.id) ?? 'origin';
    if (loc.up) out.push({ body: loc.id, kind: 'location', direction: 'height', from, label: loc.up.label, valueMm: loc.up.valueMm });
    if (loc.across) out.push({ body: loc.id, kind: 'location', direction: 'width', from, label: loc.across.label, valueMm: loc.across.valueMm });
  }
  return out;
}

const NOOP_RAYCAST = () => null;

const LABEL_FONT_FAMILY = 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';
const LABEL_FONT_SIZE_PX = 10;
const LABEL_HEIGHT_PX = 14;
const LABEL_PAD_X_PX = 4;
const LABEL_RADIUS_PX = 2;
const LABEL_CANVAS_SCALE = 3;

export interface LabelSpriteData {
  texture: THREE.CanvasTexture;
  widthPx: number;
  heightPx: number;
}

/**
 * Maps a dimension label's anchor to `THREE.Sprite.center` UV coordinates
 * (where `(0, 0)` is bottom-left and `(1, 1)` is top-right).
 */
// eslint-disable-next-line react-refresh/only-export-components
export function labelAnchorCenter(anchor: 'centre' | 'left' | 'right'): [number, number] {
  if (anchor === 'left') return [0, 0.5];
  if (anchor === 'right') return [1, 0.5];
  return [0.5, 0.5];
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  if (typeof ctx.roundRect === 'function') {
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, r);
    return;
  }
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

/**
 * Renders a dimension figure into a crisp supersampled WebGL `CanvasTexture`
 * pill so labels appear identically in the interactive viewport AND in
 * `gl.domElement.toDataURL()` screenshots (HTML overlays are omitted by WebGL
 * canvas capture).
 */
// eslint-disable-next-line react-refresh/only-export-components
export function createDimensionLabelTexture(
  text: string,
  { location, dark, scale = LABEL_CANVAS_SCALE }: { location: boolean; dark: boolean; scale?: number },
): LabelSpriteData | null {
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  const font = `600 ${LABEL_FONT_SIZE_PX}px ${LABEL_FONT_FAMILY}`;
  ctx.font = font;
  const measured = ctx.measureText(text).width;
  const textWidthPx = Number.isFinite(measured) && measured > 0 ? measured : text.length * 6.5;
  const widthPx = Math.max(14, Math.ceil(textWidthPx + LABEL_PAD_X_PX * 2));
  const heightPx = LABEL_HEIGHT_PX;

  canvas.width = Math.max(1, Math.ceil(widthPx * scale));
  canvas.height = Math.max(1, Math.ceil(heightPx * scale));

  // Resizing a canvas resets its 2D context state, so apply scale and styles after.
  ctx.scale(scale, scale);
  drawRoundedRect(ctx, 0.5, 0.5, widthPx - 1, heightPx - 1, LABEL_RADIUS_PX);
  ctx.fillStyle = dark ? 'rgba(15, 23, 42, 0.92)' : 'rgba(255, 255, 255, 0.92)';
  ctx.fill();
  ctx.lineWidth = 0.75;
  ctx.strokeStyle = dark ? 'rgba(148, 163, 184, 0.25)' : 'rgba(15, 23, 42, 0.14)';
  ctx.stroke();

  ctx.font = font;
  ctx.fillStyle = location
    ? (dark ? '#22d3ee' : '#0e7490')
    : (dark ? '#fbbf24' : '#b45309');
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, widthPx / 2, heightPx / 2 + 0.5);

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = false;
  texture.needsUpdate = true;

  return { texture, widthPx, heightPx };
}

const toothSigCache = new WeakMap<object, string>();
function toothSignatureOf(tooth: BodyMesh['toothForm']): string {
  if (!tooth) return '';
  let sig = toothSigCache.get(tooth);
  if (sig === undefined) {
    sig = JSON.stringify(tooth);
    toothSigCache.set(tooth, sig);
  }
  return sig;
}

function buildNodeLookup(nodes: SceneNode[]): Map<string, SceneNode> {
  const map = new Map<string, SceneNode>();
  const walk = (list: SceneNode[] | undefined) => {
    for (const n of list || []) {
      map.set(n.id, n);
      if (n.children?.length) walk(n.children);
    }
  };
  walk(nodes);
  return map;
}

export function DimensionOverlay() {
  const view = useStore((s) => (s.dimsEnabled && isDrawingView(s.cameraView) ? s.cameraView : null));
  if (!view) return null;
  return <DimensionOverlayActive view={view} />;
}

function DimensionOverlayActive({ view }: { view: DrawingView }) {
  const selectedNodeId = useStore((s) => s.selectedNodeId);
  // The body open in the lattice editor is measured too, selected or not: it
  // is the one being drawn, and selecting another to line it up against
  // should not take its figures away.
  const latticeNodeId = useStore((s) => s.latticeNodeId);
  const scene = useThree((s) => s.scene);
  // A section view dimensions the cut face instead of the outside.
  const sectionOn = useSection((s) => s.enabled);
  const sectionAt = useSection((s) => s.at);
  const setCut = useSection((s) => s.setCut);
  // The merge for parts drawn as overlapping pieces; measured again once it loads.
  const [mergeReady, setMergeReady] = useState(() => sectionMerge() !== null);
  useEffect(() => {
    if (!sectionOn || mergeReady) return;
    let live = true;
    loadSectionMerge().then(() => { if (live) setMergeReady(true); }).catch(() => {});
    return () => { live = false; };
  }, [sectionOn, mergeReady]);

  // Tagged with what it was measured for, so a change of view or selection
  // never draws the last one's figures on the new sheet while it re-measures.
  const [found, setFound] = useState<{
    key: string;
    dims: BodyDimensions[];
    locations: LocationDim[];
    live: LiveDimension[];
    cut: DrawnCut | null;
    at: number | null;
  }>({ key: '', dims: [], locations: [], live: [], cut: null, at: null });
  const measuring = `${view}|${selectedNodeId ?? ''}|${latticeNodeId ?? ''}|${sectionOn ? `cut:${sectionAt ?? 'auto'}:${mergeReady}` : ''}`;
  const [mpp, setMpp] = useState(0);
  const [square, setSquare] = useState(false);
  const cache = useRef(new Map<string, { signature: string; dims: BodyDimensions | null }>());
  // null (not '') so an empty scene or hidden selected node still runs once and clears stale state.
  const lastSignature = useRef<string | null>(null);
  const lastPoll = useRef(0);
  const lastMppAt = useRef(0);
  const lastSnapshot = useRef<{
    nodes: SceneNode[] | undefined;
    recompileId: number;
    hiddenNodeIds: string[];
    isPlaying: boolean;
  } | null>(null);
  const forward = useMemo(() => new THREE.Vector3(), []);

  // A new view or a new selection measures from scratch.
  useEffect(() => {
    cache.current.clear();
    lastSignature.current = null;
    lastPoll.current = 0;
    lastSnapshot.current = null;
  }, [view, selectedNodeId, latticeNodeId, sectionOn, sectionAt, mergeReady]);

  useFrame(({ camera, size }) => {
    const ortho = camera as THREE.OrthographicCamera;
    if (!ortho.isOrthographicCamera) {
      if (square) setSquare(false);
      return;
    }
    camera.getWorldDirection(forward);
    const vf = VIEW_AXES[view].forward;
    const isSquare = (forward.x * vf[0] + forward.y * vf[2] - forward.z * vf[1]) >= SQUARE_TO_VIEW;
    if (isSquare !== square) setSquare(isSquare);

    const now = performance.now();
    const perPixel = (ortho.top - ortho.bottom) / (ortho.zoom * Math.max(1, size.height));
    if (
      Number.isFinite(perPixel) && perPixel > 0 &&
      (!(mpp > 0) || (Math.abs(perPixel / mpp - 1) > 0.02 && now - lastMppAt.current >= 50))
    ) {
      lastMppAt.current = now;
      setMpp(perPixel);
    }

    if (!isSquare) return;
    if (now - lastPoll.current < POLL_MS) return;
    lastPoll.current = now;

    // While paused, skip traversing the Three.js scene during pan/zoom if
    // nothing in the scene graph or compiled model changed since the last poll.
    const st = useStore.getState();
    const nodes = st.sceneGraph.nodes;
    const prevSnap = lastSnapshot.current;
    if (
      !st.isPlaying &&
      !st.sculptNodeId &&
      !st.latticeNodeId &&
      !st.draggedNodeId &&
      !st.gestureStatus &&
      lastSignature.current !== null &&
      prevSnap &&
      prevSnap.nodes === nodes &&
      prevSnap.recompileId === st.recompileId &&
      prevSnap.hiddenNodeIds === st.hiddenNodeIds &&
      prevSnap.isPlaying === st.isPlaying
    ) {
      return;
    }
    lastSnapshot.current = {
      nodes,
      recompileId: st.recompileId,
      hiddenNodeIds: st.hiddenNodeIds,
      isPlaying: st.isPlaying,
    };

    const only = selectedNodeId ? new Set([selectedNodeId, ...(latticeNodeId ? [latticeNodeId] : [])]) : null;
    const pieces = drawnPieces(scene, only);
    const nodeLookup = buildNodeLookup(nodes);
    const nodeMap = new Map<string, SceneNode | null>();
    const toothMap = new Map<string, BodyMesh['toothForm']>();
    const bodySigs = new Map<string, string>();
    let signature = '';
    for (const [id, entry] of pieces) {
      const node = nodeLookup.get(id) ?? null;
      nodeMap.set(id, node);
      const tooth = sectionOn ? undefined : toothFormOf(id, node);
      toothMap.set(id, tooth);
      const bakedEuler = node && isNodeRotationBaked(node) && node.euler ? node.euler.join(',') : '';
      const toothSig = toothSignatureOf(tooth);
      const fullSig = `${entry.signature}|e:${bakedEuler}|t:${toothSig}`;
      bodySigs.set(id, fullSig);
      signature += `${id}=${fullSig.length}:${hashOf(fullSig)}|`;
    }
    const links = sectionOn ? [] : locationLinks(pieces.keys(), nodes);
    if (links.length > 0) {
      let locSig = '';
      for (const l of links) {
        locSig += `${l.id}:${l.parent ?? ''}:${l.from.map((v) => v.toFixed(5)).join(',')}>${l.to.map((v) => v.toFixed(5)).join(',')};`;
      }
      signature += `#L=${locSig.length}:${hashOf(locSig)}`;
    }
    if (signature === lastSignature.current) return;
    lastSignature.current = signature;

    if (sectionOn) {
      const cut = measureSection(pieces, view, sectionAt, nodeMap);
      const live = liveList(cut.dims, [], new Map(), view);
      setFound({ key: measuring, dims: cut.dims, locations: [], live, cut: cut.cut, at: cut.at });
      return;
    }

    // Per body, so a sim moving one part re-measures that part alone.
    const next: BodyDimensions[] = [];
    const keptIds = new Set<string>();
    for (const [id, entry] of pieces) {
      const fullSig = bodySigs.get(id) ?? entry.signature;
      let hit = cache.current.get(id);
      if (!hit || hit.signature !== fullSig) {
        hit = {
          signature: fullSig,
          dims: bodyViewDimensions(bodyMesh(id, entry.pieces, toothMap.get(id), nodeMap.get(id)), view),
        };
        cache.current.set(id, hit);
      }
      const d = hit.dims;
      if (!d) continue;
      if (d.bounds.u[1] - d.bounds.u[0] > MAX_PART_M || d.bounds.v[1] - d.bounds.v[0] > MAX_PART_M) continue;
      next.push(d);
      keptIds.add(id);
    }
    const keptLinks = links.filter((l) => keptIds.has(l.id));
    const located = selectedNodeId || keptLinks.length <= MAX_LOCATIONS ? locationDimensions(keptLinks, view) : [];
    const live = liveList(next, located, new Map(keptLinks.map((l) => [l.id, l.parent])), view);
    setFound({ key: measuring, dims: next, locations: located, live, cut: null, at: null });
  });

  const drawing = useMemo(
    () => (square && mpp > 0 && found.key === measuring ? layOut(found.dims, found.locations, view, mpp) : null),
    [view, square, mpp, found, measuring],
  );
  // Keep liveDimensions strictly in sync with what is actually drawn on screen
  // (empty when off-axis, perspective, dims off, empty/hidden selection, or mpp === 0).
  useEffect(() => {
    setLiveDimensions(drawing ? found.live : []);
  }, [drawing, found.live]);
  // The cut is drawn by SectionCut, only while the figures are.
  useEffect(() => {
    setCut(drawing && found.cut ? found.cut : null, drawing ? found.at : null);
  }, [drawing, found, setCut]);
  useEffect(() => () => setCut(null, null), [setCut]);

  const [dark, setDark] = useState(
    () => typeof document !== 'undefined' && document.documentElement.classList.contains('dark'),
  );
  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;
    const root = document.documentElement;
    const sync = () => setDark(root.classList.contains('dark'));
    sync();
    const obs = new MutationObserver(sync);
    obs.observe(root, { attributes: true, attributeFilter: ['class'] });
    return () => obs.disconnect();
  }, []);

  const geometries = useMemo(() => {
    const make = (array: Float32Array | undefined) => {
      const g = new THREE.BufferGeometry();
      if (array) g.setAttribute('position', new THREE.BufferAttribute(array, 3));
      return g;
    };
    return {
      lines: make(drawing?.lines),
      arrows: make(drawing?.arrows),
      locationLines: make(drawing?.locationLines),
      locationArrows: make(drawing?.locationArrows),
    };
  }, [drawing]);
  useEffect(() => () => Object.values(geometries).forEach((g) => g.dispose()), [geometries]);

  const labelSprites = useMemo(() => {
    const map = new Map<string, LabelSpriteData>();
    if (!drawing) return map;
    for (const label of drawing.labels) {
      const cacheKey = `${label.location ? 'L' : 'D'}:${label.text}`;
      if (map.has(cacheKey)) continue;
      const sprite = createDimensionLabelTexture(label.text, { location: label.location, dark });
      if (sprite) map.set(cacheKey, sprite);
    }
    return map;
  }, [drawing, dark]);
  useEffect(() => () => {
    for (const s of labelSprites.values()) s.texture.dispose();
  }, [labelSprites]);

  useEffect(() => () => setLiveDimensions([]), []);

  if (!drawing) return null;
  return (
    <group>
      {([['lines', 'arrows', COLOUR], ['locationLines', 'locationArrows', LOCATION_COLOUR]] as const).map(([lines, arrows, colour]) => (
        <group key={lines}>
          <lineSegments geometry={geometries[lines]} raycast={NOOP_RAYCAST} renderOrder={997}>
            <lineBasicMaterial color={colour} depthTest={false} transparent toneMapped={false} />
          </lineSegments>
          <mesh geometry={geometries[arrows]} raycast={NOOP_RAYCAST} renderOrder={998}>
            <meshBasicMaterial color={colour} depthTest={false} side={THREE.DoubleSide} transparent toneMapped={false} />
          </mesh>
        </group>
      ))}
      {drawing.labels.map((label) => {
        const sprite = labelSprites.get(`${label.location ? 'L' : 'D'}:${label.text}`);
        if (!sprite) return null;
        const [cx, cy] = labelAnchorCenter(label.anchor);
        return (
          <sprite
            key={label.key}
            position={label.at}
            center={[cx, cy]}
            scale={[sprite.widthPx * mpp, sprite.heightPx * mpp, 1]}
            raycast={NOOP_RAYCAST}
            renderOrder={999}
          >
            <spriteMaterial
              map={sprite.texture}
              transparent
              depthTest={false}
              depthWrite={false}
              toneMapped={false}
            />
          </sprite>
        );
      })}
    </group>
  );
}

/**
 * The section through the parts: one plane square to the view for all of
 * them, where `at` says along their depth or, unset, where it shows most; each
 * part's cut face, dimensioned. Parts the plane misses (or oversized floor/sky
 * slabs > MAX_PART_M) are left out.
 */
// eslint-disable-next-line react-refresh/only-export-components
export function measureSection(
  pieces: Map<string, { pieces: DrawnPiece[] }>,
  view: DrawingView,
  at: number | null,
  nodeMap?: Map<string, SceneNode | null>,
): { dims: BodyDimensions[]; cut: DrawnCut | null; at: number | null } {
  const { forward, right, up } = VIEW_AXES[view];
  const withinPartLimit = (m: BodyMesh) => {
    const p = m.positions;
    if (p.length < 9 || m.faces.length < 3) return false;
    let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
    for (let i = 0; i + 2 < p.length; i += 3) {
      const x = p[i], y = p[i + 1], z = p[i + 2];
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
      const u = x * right[0] + y * right[1] + z * right[2];
      const v = x * up[0] + y * up[1] + z * up[2];
      if (u < u0) u0 = u; if (u > u1) u1 = u;
      if (v < v0) v0 = v; if (v > v1) v1 = v;
    }
    return Number.isFinite(u0) && Number.isFinite(u1) && Number.isFinite(v0) && Number.isFinite(v1) &&
      u1 - u0 <= MAX_PART_M && v1 - v0 <= MAX_PART_M;
  };
  // Each part whole, and each of its pieces on its own: a part built from
  // overlapping solids is cut piece by piece and the cuts merged.
  const parts3 = [...pieces]
    .map(([id, entry]) => ({
      mesh: bodyMesh(id, entry.pieces, undefined, nodeMap?.get(id)),
      pieces: entry.pieces.map((piece) => bodyMesh(id, [piece])),
    }))
    .filter(({ mesh }) => withinPartLimit(mesh));
  const merge = sectionMerge() ?? undefined;
  const allPositions: number[] = [];
  const allFaces: number[] = [];
  for (const { mesh: m } of parts3) {
    const base = allPositions.length / 3;
    for (let i = 0; i < m.positions.length; i++) allPositions.push(m.positions[i]);
    for (let i = 0; i < m.faces.length; i++) allFaces.push(m.faces[i] + base);
  }
  const all: BodyMesh = { id: 'all', positions: allPositions, faces: allFaces };
  if (!all.faces.length) return { dims: [], cut: null, at: null };
  const chosen = at ?? bestSectionAt(all, view, parts3.flatMap((p) => p.pieces), merge);
  const { normal, offset } = sectionPlane(all, view, chosen);
  const dims: BodyDimensions[] = [];
  const parts: DrawnCut['parts'] = [];
  for (const { mesh, pieces: own } of parts3) {
    const section = sectionOf(mesh, view, offset, own, merge);
    if (!section) continue;
    // The cut face is a 2D slab lying in the view's cut plane. If the part's 3D
    // frame is tilted out of that plane (no axis aligned with `forward`), measuring
    // the slab on the tilted frame foreshortens its true cross-section by cos(theta).
    const frameAlignedToCut = section.body.frame?.some((a) => Math.abs(dot(a, forward)) > 0.999) ?? false;
    const sectionBody = section.body.frame && !frameAlignedToCut
      ? { ...section.body, frame: undefined }
      : section.body;
    const d = bodyViewDimensions(sectionBody, view);
    if (d) dims.push(d);
    parts.push({ id: mesh.id, fill: section.fill, loops: section.loops });
  }
  return { dims, cut: { normal, offset, parts }, at: chosen };
}

/** A short fingerprint of a long signature. */
function hashOf(text: string): number {
  let h = 0;
  for (let i = 0; i < text.length; i++) h = (h * 31 + text.charCodeAt(i)) | 0;
  return h;
}

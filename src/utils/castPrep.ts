/**
 * "Prepare for casting": the edge breaks and draft a pattern wants, put onto
 * every part in the scene at once, and taken off again.
 *
 * Two treatments, in this order:
 *
 *   - Edges. Outside edges are chamfered, because a sharp edge on a pattern
 *     leaves a knife-edge of sand that crumbles into the cavity; inside corners
 *     are filleted, because a sharp one is a hot spot the casting cracks at.
 *     They go on as ordinary parametric roundings (node.edgeRounds), so they
 *     stay editable in the Edges card. Sizes are picked per edge so that one
 *     short edge does not hold every other edge on the body down to its size.
 *
 *   - Draft (sand only). Every wall is tapered so the pattern draws from the
 *     ram: walls lean away from the parting plane by `deg`. There is no
 *     parametric form for that, so it is BAKED — each body's drawn shape, edges
 *     and all, becomes mesh geoms — and the shape fields it replaced are kept on
 *     `sceneGraph.castPrep.originals` so switching it off restores them.
 *
 * Everything here is pure: a scene in, a scene (or a plan) out. The async half —
 * finding edges and compiling roundings — is in castPrepRunner.ts.
 */
import * as THREE from 'three';
import type { CastPrep, EdgeRoundFeature, SceneGeom, SceneGraph, SceneNode } from '../types/scene';
import { resolveCsgGeoms, statedBooleanMass } from './csg';
import { appendBaseGeomTriangles } from './geomSurface';
import { getGeomFrame, getNodeWorldTransform } from './laserCutExporter';
import { maxSizeFor, sameEdge, suggestedSize, type EdgeCandidate } from './featureEdges';
import { normalizeRoundEdge } from './edgeRound';
import { isBoughtIn } from './boughtIn';
import { fromPullZ, rotateTrisToPullZ, toPullZ, type CardinalPullDirection } from './pullAxis';

// ---------------------------------------------------------------------------
// The shape of a body, as prep sees it
// ---------------------------------------------------------------------------

/**
 * The node fields that make up a body's shape — what prep overwrites, so what it
 * keeps and puts back. The generator flags are in here too: a baked wedge that
 * still said it was a wedge would be regenerated from its parameters on the
 * next edit and lose its draft without anybody noticing.
 */
export const SHAPE_KEYS = [
  'geoms',
  'csgEnabled', 'csgCollision', 'csgHash', 'csgScad', 'csgVolume', 'csgHullVolume', 'csgCentroid', 'csgWarning', 'csgError',
  'edgeRounds', 'edgeRoundsLost',
  'collisionHash', 'collisionDecomposed', 'collisionSolidity', 'collisionWarning', 'collisionError',
  'scad', 'isWedge', 'isPyramid', 'isCone', 'isTorus', 'isTube', 'isCurve',
  'isSculpt', 'sculptBase', 'sculptVersion', 'sculptEdited',
  'isLattice', 'latticeCage', 'latticeSubdiv', 'latticeThickness', 'latticeOrigin', 'latticeVersion', 'latticeBaked', 'latticeEdited',
] as const satisfies readonly (keyof SceneNode)[];

/** A body's shape fields, copied deep enough that editing the node cannot reach them. */
export function snapshotShape(node: SceneNode): Partial<SceneNode> {
  const out: Record<string, unknown> = {};
  for (const k of SHAPE_KEYS) {
    if (node[k] === undefined) continue;
    // Vertex arrays are replaced wholesale, never edited in place (cloneGeom
    // relies on the same), so a shallow copy of each geom is enough.
    out[k] = k === 'geoms' ? (node.geoms || []).map((g) => ({ ...g })) : structuredClone(node[k]);
  }
  return out as Partial<SceneNode>;
}

/** Puts a snapshot back: every shape field the node has now goes, the saved ones return. */
export function restoreShape(node: SceneNode, shape: Partial<SceneNode>): void {
  const rec = node as unknown as Record<string, unknown>;
  for (const k of SHAPE_KEYS) delete rec[k];
  // A copy, because the snapshot lives on in the undo history's castPrep.
  Object.assign(node, snapshotShape(shape as SceneNode));
  if (!node.geoms) node.geoms = [];
}

/** A CastPrep whose entries can be edited without touching one shared with the undo history. */
export function copyPrep(prep: CastPrep): CastPrep {
  return {
    ...prep,
    originals: Object.fromEntries(Object.entries(prep.originals).map(([id, e]) => [id, { ...e }])),
    skipped: [...prep.skipped],
  };
}

/** FNV-1a over a run of numbers: enough to notice an edit, cheap on a big mesh. */
function hashNumbers(values: ArrayLike<number> | undefined, h = 0x811c9dc5): number {
  if (!values) return h;
  for (let i = 0; i < values.length; i++) {
    // Rounded to a micron so a float round-trip is not mistaken for an edit.
    const v = Math.round((values[i] || 0) * 1e6) | 0;
    h ^= v & 0xffff; h = Math.imul(h, 0x01000193);
    h ^= v >>> 16; h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * What a body's shape is, as a string that changes when anybody edits it.
 *
 * Only AUTHORED geoms count. A boolean's generated mesh and colliders are
 * rewritten every time the compiler lands, and that is not an edit.
 */
export function shapeSignature(node: SceneNode): string {
  const geoms = (node.geoms || []).filter((g) => !g.csgDerived).map((g) => {
    const { vertices, faces, renderVertices, baseVertices: _bv, baseRenderVertices: _brv, paint: _p, ...rest } = g;
    return {
      ...rest,
      mesh: vertices || faces || renderVertices
        ? [vertices?.length ?? 0, faces?.length ?? 0, hashNumbers(renderVertices ?? vertices), hashNumbers(faces)]
        : undefined,
    };
  });
  return JSON.stringify({ geoms, edgeRounds: node.edgeRounds ?? null, scad: node.scad ?? null });
}

// ---------------------------------------------------------------------------
// Which bodies
// ---------------------------------------------------------------------------

/** Bodies that are never part of the casting, whatever they are made of. */
function notAPart(node: SceneNode): string | null {
  if (node.isHardwareComponent || isBoughtIn(node)) return 'It is a bought-in component, not a cast part.';
  if (node.isPulleyRope) return 'A rope is not a cast part.';
  if (node.isComposite) return 'A cable, rope or cloth is not a cast part.';
  return null;
}

/** Every body in the tree, parents before children, with its world matrix. */
export function eachBody(scene: SceneGraph): { node: SceneNode; world: THREE.Matrix4 }[] {
  const out: { node: SceneNode; world: THREE.Matrix4 }[] = [];
  const walk = (list: SceneNode[], parent?: THREE.Matrix4) => {
    for (const node of list || []) {
      const world = getNodeWorldTransform(node, parent);
      out.push({ node, world });
      walk(node.children || [], world);
    }
  };
  walk(scene.nodes);
  return out;
}

/**
 * A visual-only geom someone put there — a label, trim — which is not cast.
 * NOT a boolean's generated mesh: that is marked visual too once colliders do
 * its colliding, and it is the very shape being cast.
 */
function isDecor(geom: SceneGeom): boolean {
  return geom.role === 'visual' && !geom.csgDerived;
}

/**
 * Appends the untextured base triangles of a solid geom in world space, with
 * outward-facing normals. Surface textures (embossed/engraved relief patterns)
 * are NOT baked into the drafted base mesh: they stay attached as declarative
 * `textures` metadata and are generated asynchronously by the surface-texture
 * worker on top of the drafted solid.
 */
function appendBaseSolidTriangles(geom: SceneGeom, bodyWorld: THREE.Matrix4, out: number[]): boolean {
  const start = out.length;
  const frame = getGeomFrame(geom);
  const geomWorld = bodyWorld.clone().multiply(frame.matrix);
  if (!appendBaseGeomTriangles(geom, frame.halfLen, geomWorld, out)) return false;

  let vol6 = 0;
  for (let i = start; i + 8 < out.length; i += 9) {
    const ax = out[i], ay = out[i + 1], az = out[i + 2];
    const bx = out[i + 3], by = out[i + 4], bz = out[i + 5];
    const cx = out[i + 6], cy = out[i + 7], cz = out[i + 8];
    vol6 += ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx);
  }
  if (vol6 < 0) {
    for (let i = start; i + 8 < out.length; i += 9) {
      const bx = out[i + 3], by = out[i + 4], bz = out[i + 5];
      out[i + 3] = out[i + 6]; out[i + 4] = out[i + 7]; out[i + 5] = out[i + 8];
      out[i + 6] = bx; out[i + 7] = by; out[i + 8] = bz;
    }
  }
  return true;
}

/**
 * The triangles a body draws, in world space, one run per solid geom and each
 * wound outward. Empty for a body with nothing solid (the ground plane).
 */
export function bodySolids(node: SceneNode, world: THREE.Matrix4): { geom: SceneGeom; tris: number[] }[] {
  const out: { geom: SceneGeom; tris: number[] }[] = [];
  for (const geom of resolveCsgGeoms(node, 'render')) {
    if (geom.role === 'collision' || isDecor(geom)) continue;
    const tris: number[] = [];
    if (appendBaseSolidTriangles(geom, world, tris) && tris.length > 0) out.push({ geom, tris });
  }
  return out;
}

/** Why prep leaves a body out entirely; null when it treats it. */
export function whyNotPrepped(node: SceneNode, world: THREE.Matrix4): string | null {
  return notAPart(node) ?? (bodySolids(node, world).length === 0 ? 'It has no solid shape.' : null);
}

// ---------------------------------------------------------------------------
// Edges
// ---------------------------------------------------------------------------

/** Below this an edge break is noise, and the rounding solid costs more than it gives. */
export const MIN_EDGE_BREAK = 0.0003;

export interface EdgePlan {
  /** The body's roundings after prep: what it had, plus the new ones. */
  features: EdgeRoundFeature[];
  /** How many edges were given a break. */
  broken: number;
  /** Edges left sharp because nothing over MIN_EDGE_BREAK fits on them. */
  sharp: number;
  /** A point on each of the first few sharp edges, body frame. */
  sharpAt: number[][];
  /** The largest chamfer and fillet actually used, metres. */
  chamfer: number;
  fillet: number;
}

/**
 * The chamfer to aim for on a body: the edge-round tool's own suggestion (about
 * 8% of its smallest dimension, on a friendly number), or what was asked for.
 * The inside fillet is half again as big, the usual pattern-maker's ratio — an
 * inside radius smaller than the outside break reads as a crack starter.
 */
export function edgeTargets(smallestDimension: number, sizeMm: number | 'auto'): { chamfer: number; fillet: number } {
  const chamfer = sizeMm === 'auto' ? suggestedSize(smallestDimension, 0) : Math.max(0, sizeMm) / 1000;
  const fillet = Math.round((chamfer * 1.5) / 0.00025) * 0.00025;
  return { chamfer, fillet };
}

/**
 * Plans one body's edge breaks.
 *
 * Every outside edge gets a chamfer and every inside corner a fillet, each as
 * big as the target or as big as fits on that edge, whichever is smaller, on a
 * 0.1 mm grid. A feature carries one size, so edges are grouped by the size
 * they end up with. Edges the body already rounds are left as they are, and
 * `skip` can leave out more (the ones on the parting plane, which must stay
 * sharp or the sand overhangs the break).
 */
/**
 * Minimum flat land kept on each side of a rounding (0.1 mm per side = 0.2 mm
 * between two opposing roundings on the same face) so counterbore shelves and
 * thin walls never pinch down to a 0.01 mm sliver at OpenSCAD's weld grid.
 */
const EDGE_FIT_CLEARANCE = 0.0001;

export function planEdgeRounds(
  edges: EdgeCandidate[],
  smallestDimension: number,
  sizeMm: number | 'auto',
  existing: EdgeRoundFeature[] = [],
  skip: (e: EdgeCandidate) => boolean = () => false,
): EdgePlan {
  const target = edgeTargets(smallestDimension, sizeMm);
  const groups = new Map<string, EdgeRoundFeature>();
  let broken = 0, sharp = 0, chamfer = 0, fillet = 0;
  const sharpAt: number[][] = [];

  for (const raw of edges) {
    const fixedEdge = normalizeRoundEdge(raw.edge);
    const e = fixedEdge === raw.edge ? raw : { ...raw, edge: fixedEdge };
    if (existing.some((f) => f.edges.some((x) => sameEdge(x, e.edge)))) continue;
    if (skip(e)) continue;
    const mode: 'chamfer' | 'fillet' = e.edge.convex ? 'chamfer' : 'fillet';
    const want = mode === 'chamfer' ? target.chamfer : target.fillet;
    const fits = Math.max(0, maxSizeFor([e], mode) - EDGE_FIT_CLEARANCE);
    const size = Math.floor(Math.min(want, fits) * 1e4 + 1e-6) / 1e4;
    if (!(size >= MIN_EDGE_BREAK)) {
      sharp++;
      if (sharpAt.length < 5) {
        const g = e.edge;
        sharpAt.push(g.kind === 'line'
          ? g.a.map((v, i) => (v + g.b[i]) / 2)
          : g.centre.map((v, i) => v + g.ref[i] * g.radius));
      }
      continue;
    }
    const key = `${mode}:${size}`;
    let f = groups.get(key);
    if (!f) { f = { mode, size, edges: [] }; groups.set(key, f); }
    f.edges.push(e.edge);
    broken++;
    if (mode === 'chamfer') chamfer = Math.max(chamfer, size); else fillet = Math.max(fillet, size);
  }

  return { features: [...existing, ...groups.values()], broken, sharp, sharpAt, chamfer, fillet };
}

/**
 * Whether an edge lies in the parting plane. It is the flat back the pattern is
 * rammed on, so breaking it would leave sand overhanging the break.
 */
export function edgeOnPlane(e: EdgeCandidate, bodyWorld: THREE.Matrix4, planeZ: number, tol = 1e-4): boolean {
  const z = (p: number[]) => new THREE.Vector3(p[0], p[1], p[2]).applyMatrix4(bodyWorld).z;
  if (e.edge.kind === 'line') return Math.abs(z(e.edge.a) - planeZ) < tol && Math.abs(z(e.edge.b) - planeZ) < tol;
  const axis = new THREE.Vector3(...(e.edge.axis as [number, number, number]))
    .transformDirection(bodyWorld);
  return Math.abs(Math.abs(axis.z) - 1) < 1e-3 && Math.abs(z(e.edge.centre) - planeZ) < tol;
}

// ---------------------------------------------------------------------------
// Draft
// ---------------------------------------------------------------------------

export interface DraftParams {
  /** Taper, degrees from vertical. */
  deg: number;
  /** 'add': far faces stay put and walls grow toward the plane. 'remove': parting stays nominal and far faces shrink. 'centre': half in, half out. */
  mode: 'add' | 'remove' | 'centre';
  /** World Z of the parting plane (in the pull frame), metres. */
  partingZ: number;
  /** Pull axis along which walls are tapered (default '+z'). */
  pullDirection?: CardinalPullDirection;
}

/** Welding tolerance: well under any real feature, well over float noise. */
const WELD = 1e-7;

/**
 * Tapers one closed, outward-wound triangle soup (world, metres, 9 numbers per
 * triangle) and hands it back indexed.
 *
 * Every vertex moves only sideways, by an amount set by its height relative to
 * its own local wall/feature reach (not the entire body's global Z extents):
 *
 *   - h = |z − partingZ|, and H the local wall component's furthest reach on that side.
 *   - add:    out by (H − h)·tanθ — far faces nominal, the parting line grows.
 *   - remove: in by h·tanθ — the parting line nominal, the far faces shrink.
 *
 * Using per-wall-component local reach prevents tall features (e.g. a 65 mm
 * hook on a 13 mm base plate) from over-drafting small holes or low walls on
 * the base plate and pinching them shut.
 *
 * Which way a vertex moves is a least-squares miter of the walls around it:
 * d·ĥᵢ = offsetᵢ for each wall's horizontal normal ĥᵢ, so a box's faces stay
 * flat and its corners move √2 as far, and perpendicular walls of different
 * heights meet cleanly. Faces that are flat to within 3° (tops, floors) have
 * no say. Finally, an iterative triangle-orientation guard scales back any
 * local displacement that would pinch or invert a triangle (e.g. a deep small
 * hole or thin wall under aggressive draft).
 */
export function draftTriangles(
  tris: ArrayLike<number>,
  p: DraftParams,
  _extents?: { minZ: number; maxZ: number },
): { positions: number[]; faces: number[]; undraftedPositions: number[] } {
  const index = new Map<string, number>();
  const positions: number[] = [];
  const faces: number[] = [];
  const vertexOf = (x: number, y: number, z: number): number => {
    const key = `${Math.round(x / WELD)},${Math.round(y / WELD)},${Math.round(z / WELD)}`;
    let i = index.get(key);
    if (i === undefined) {
      i = positions.length / 3;
      index.set(key, i);
      positions.push(x, y, z);
    }
    return i;
  };
  for (let t = 0; t + 8 < tris.length; t += 9) {
    const a = vertexOf(tris[t], tris[t + 1], tris[t + 2]);
    const b = vertexOf(tris[t + 3], tris[t + 4], tris[t + 5]);
    const c = vertexOf(tris[t + 6], tris[t + 7], tris[t + 8]);
    if (a === b || b === c || a === c) continue;
    faces.push(a, b, c);
  }

  const n = positions.length / 3;
  const faceCount = faces.length / 3;

  // Classify faces and store unit normals, horizontal unit normals, and Z bounds.
  const FLAT = Math.sin((3 * Math.PI) / 180);
  const STEEP = Math.sin((20 * Math.PI) / 180);
  const H_COS = Math.cos((50 * Math.PI) / 180);
  const N_COS = Math.cos((50 * Math.PI) / 180);

  const isWall = new Uint8Array(faceCount);
  const fNx = new Float64Array(faceCount);
  const fNy = new Float64Array(faceCount);
  const fNz = new Float64Array(faceCount);
  const fHx = new Float64Array(faceCount);
  const fHy = new Float64Array(faceCount);
  const fHl = new Float64Array(faceCount);
  const fMinZ = new Float64Array(faceCount);
  const fMaxZ = new Float64Array(faceCount);
  // Undrafted unnormalized cross products for the post-draft inversion guard.
  const oldN = new Float64Array(faceCount * 3);
  const oldN2 = new Float64Array(faceCount);

  for (let f = 0; f < faceCount; f++) {
    const ia = faces[f * 3] * 3, ib = faces[f * 3 + 1] * 3, ic = faces[f * 3 + 2] * 3;
    const ux = positions[ib] - positions[ia], uy = positions[ib + 1] - positions[ia + 1], uz = positions[ib + 2] - positions[ia + 2];
    const vx = positions[ic] - positions[ia], vy = positions[ic + 1] - positions[ia + 1], vz = positions[ic + 2] - positions[ia + 2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    oldN[f * 3] = nx; oldN[f * 3 + 1] = ny; oldN[f * 3 + 2] = nz;
    const n2 = nx * nx + ny * ny + nz * nz;
    oldN2[f] = n2;
    const len = Math.sqrt(n2);
    if (len === 0) continue;
    const hl = Math.hypot(nx, ny) / len;
    if (hl < FLAT) continue;
    isWall[f] = 1;
    fNx[f] = nx / len; fNy[f] = ny / len; fNz[f] = nz / len;
    fHx[f] = nx / (hl * len); fHy[f] = ny / (hl * len);
    fHl[f] = hl;
    const za = positions[ia + 2], zb = positions[ib + 2], zc = positions[ic + 2];
    fMinZ[f] = Math.min(za, zb, zc);
    fMaxZ[f] = Math.max(za, zb, zc);
  }

  // Group connected wall faces into local features via union-find so each wall
  // (e.g. a base-plate hole vs a tall hook) drafts from its own local height.
  const parent = new Int32Array(faceCount);
  for (let f = 0; f < faceCount; f++) parent[f] = f;
  const find = (x: number): number => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]];
      x = parent[x];
    }
    return x;
  };
  const union = (a: number, b: number) => {
    const ra = find(a), rb = find(b);
    if (ra !== rb) parent[ra] = rb;
  };

  const edgeOwner = new Map<number, number>();
  for (let f = 0; f < faceCount; f++) {
    if (!isWall[f]) continue;
    const i0 = faces[f * 3], i1 = faces[f * 3 + 1], i2 = faces[f * 3 + 2];
    const edges: [number, number][] = [[i0, i1], [i1, i2], [i2, i0]];
    for (let e = 0; e < 3; e++) {
      const u = edges[e][0], v = edges[e][1];
      const key = u < v ? u * n + v : v * n + u;
      const other = edgeOwner.get(key);
      if (other === undefined) {
        edgeOwner.set(key, f);
      } else if (
        Math.max(fHl[f], fHl[other]) >= STEEP
        && fHx[f] * fHx[other] + fHy[f] * fHy[other] >= H_COS
        && fNx[f] * fNx[other] + fNy[f] * fNy[other] + fNz[f] * fNz[other] >= N_COS
      ) {
        union(f, other);
      }
    }
  }

  const compMinZ = new Float64Array(faceCount).fill(Infinity);
  const compMaxZ = new Float64Array(faceCount).fill(-Infinity);
  for (let f = 0; f < faceCount; f++) {
    if (!isWall[f]) continue;
    const r = find(f);
    if (fMinZ[f] < compMinZ[r]) compMinZ[r] = fMinZ[f];
    if (fMaxZ[f] > compMaxZ[r]) compMaxZ[r] = fMaxZ[f];
  }

  // Per vertex: Σ ĥĥᵀ (a11, a12, a22) and Σ offset·ĥ (b1, b2).
  const tan = Math.tan((p.deg * Math.PI) / 180);
  const acc = new Float64Array(n * 5);
  const maxAbsOffset = new Float64Array(n);
  for (let f = 0; f < faceCount; f++) {
    if (!isWall[f]) continue;
    const r = find(f);
    const upReach = Math.max(0, compMaxZ[r] - p.partingZ);
    const downReach = Math.max(0, p.partingZ - compMinZ[r]);
    const hx = fHx[f], hy = fHy[f];
    for (let k = 0; k < 3; k++) {
      const vi = faces[f * 3 + k];
      const z = positions[vi * 3 + 2];
      const h = Math.abs(z - p.partingZ);
      const reach = z >= p.partingZ ? upReach : downReach;
      const offset = p.mode === 'add' ? Math.max(0, reach - h) * tan : p.mode === 'centre' ? (reach / 2 - h) * tan : -h * tan;
      const absOff = Math.abs(offset);
      if (absOff > maxAbsOffset[vi]) maxAbsOffset[vi] = absOff;
      const o = vi * 5;
      acc[o] += hx * hx; acc[o + 1] += hx * hy; acc[o + 2] += hy * hy;
      acc[o + 3] += hx * offset; acc[o + 4] += hy * offset;
    }
  }

  const disp = new Float64Array(n * 2);
  for (let i = 0; i < n; i++) {
    const o = i * 5;
    const a11 = acc[o], a12 = acc[o + 1], a22 = acc[o + 2], b1 = acc[o + 3], b2 = acc[o + 4];
    const trace = a11 + a22;
    if (trace === 0) continue;
    let dx: number, dy: number;
    const det = a11 * a22 - a12 * a12;
    if (det > 1e-6 * trace * trace) {
      dx = (a22 * b1 - a12 * b2) / det;
      dy = (a11 * b2 - a12 * b1) / det;
    } else {
      // Every wall here faces one way (or two opposite ways, which cancel).
      dx = b1 / trace;
      dy = b2 / trace;
    }
    // A knife-edge corner would miter off toward infinity.
    const maxDisp = 2 * maxAbsOffset[i];
    const dl = Math.hypot(dx, dy);
    if (dl > maxDisp && dl > 0) { dx *= maxDisp / dl; dy *= maxDisp / dl; }
    disp[i * 2] = dx;
    disp[i * 2 + 1] = dy;
  }

  // Iterative triangle-orientation guard: scale back local displacement on any
  // triangle that would invert, pinch below 10% of its projected area, or flip
  // a non-undercut face into an overhang along the pull direction (which can
  // happen when clamping a vertex at the foot of a fillet leaves the strip
  // above it overhanging).
  const MIN_AREA_RATIO = 0.1;
  const UNDERCUT_SIN = Math.sin((0.5 * Math.PI) / 180);
  const MAX_CLAMP_ITERS = 24;
  const scale = new Float64Array(n).fill(1);
  const shrink = new Uint8Array(n);
  for (let iter = 0; iter < MAX_CLAMP_ITERS; iter++) {
    shrink.fill(0);
    let anyBad = false;
    for (let f = 0; f < faceCount; f++) {
      const n2 = oldN2[f];
      if (n2 < 1e-24) continue;
      const ia = faces[f * 3], ib = faces[f * 3 + 1], ic = faces[f * 3 + 2];
      const sa = scale[ia], sb = scale[ib], sc = scale[ic];
      const ax = positions[ia * 3] + disp[ia * 2] * sa;
      const ay = positions[ia * 3 + 1] + disp[ia * 2 + 1] * sa;
      const az = positions[ia * 3 + 2];
      const bx = positions[ib * 3] + disp[ib * 2] * sb;
      const by = positions[ib * 3 + 1] + disp[ib * 2 + 1] * sb;
      const bz = positions[ib * 3 + 2];
      const cx = positions[ic * 3] + disp[ic * 2] * sc;
      const cy = positions[ic * 3 + 1] + disp[ic * 2 + 1] * sc;
      const cz = positions[ic * 3 + 2];
      const ux = bx - ax, uy = by - ay, uz = bz - az;
      const vx = cx - ax, vy = cy - ay, vz = cz - az;
      const nx = uy * vz - uz * vy;
      const ny = uz * vx - ux * vz;
      const nz = ux * vy - uy * vx;
      const dot = nx * oldN[f * 3] + ny * oldN[f * 3 + 1] + nz * oldN[f * 3 + 2];
      let bad = dot < MIN_AREA_RATIO * n2;
      if (!bad) {
        const oldLen = Math.sqrt(n2);
        const newLen = Math.hypot(nx, ny, nz);
        if (newLen > 1e-12) {
          const czMid = (az + bz + cz) / 3;
          const above = czMid > p.partingZ + 1e-6;
          const below = czMid < p.partingZ - 1e-6;
          const oldNz = oldN[f * 3 + 2] / oldLen;
          const newNz = nz / newLen;
          if ((above && oldNz >= -UNDERCUT_SIN && newNz < -UNDERCUT_SIN)
            || (below && oldNz <= UNDERCUT_SIN && newNz > UNDERCUT_SIN)) {
            bad = true;
          }
        }
      }
      if (bad) {
        anyBad = true;
        shrink[ia] = 1;
        shrink[ib] = 1;
        shrink[ic] = 1;
      }
    }
    if (!anyBad) break;
    for (let i = 0; i < n; i++) {
      if (shrink[i]) scale[i] = iter === MAX_CLAMP_ITERS - 1 ? 0 : scale[i] * 0.5;
    }
  }

  const out = positions.slice();
  for (let i = 0; i < n; i++) {
    out[i * 3] += disp[i * 2] * scale[i];
    out[i * 3 + 1] += disp[i * 2 + 1] * scale[i];
  }
  return { positions: out, faces, undraftedPositions: positions };
}

/** Z-up to Y-up, as the renderer reads `vertices`. Mirrors combineBodies' private copy. */
function zupToYupFlat(zup: number[]): number[] {
  const out = new Array<number>(zup.length);
  for (let i = 0; i < zup.length; i += 3) {
    out[i] = zup[i];
    out[i + 1] = zup[i + 2];
    out[i + 2] = -zup[i + 1] + 0;
  }
  return out;
}

/** Authored positive solid geoms of a body (excluding derived meshes, cutters, visuals, and planes). */
function authoredSolids(node: SceneNode): SceneGeom[] {
  return (node.geoms || []).filter(
    (g) => !g.csgDerived && g.csg !== 'difference' && g.role !== 'visual' && g.type !== 'plane',
  );
}

/** The total mass a body's authored solid geoms state, if they state one. */
function sourceMass(node: SceneNode): number | undefined {
  const masses = authoredSolids(node).map((g) => g.mass);
  if (masses.length === 0 || masses.some((m) => m === undefined)) return undefined;
  return masses.reduce((a, b) => a! + b!, 0);
}

/** The density (kg/m³) stated on a body's authored solid geoms (or body itself), if any. */
function sourceDensity(node: SceneNode): number | undefined {
  const fromGeom = authoredSolids(node).find((g) => typeof g.density === 'number' && Number.isFinite(g.density))?.density;
  if (fromGeom !== undefined) return fromGeom;
  const bodyDensity = (node as { density?: unknown }).density;
  return typeof bodyDensity === 'number' && Number.isFinite(bodyDensity) ? bodyDensity : undefined;
}

/** Fields of a source geom that describe how it was BUILT, which a baked mesh no longer is. */
const BUILD_FIELDS = ['csg', 'csgDerived', 'fromto', 'quat', 'euler', 'latticeGeom', 'paint', 'baseVertices', 'baseRenderVertices', 'stableMesh', 'id'] as const;

/**
 * Projects a point in world space onto the closest undrafted triangle and
 * shifts it by the barycentric draft displacement of that triangle's vertices,
 * so texture seeds and faceSplits on drafted side walls follow the tapered wall.
 */
function shiftWorldPointByDraft(
  pt: THREE.Vector3,
  undrafted: number[],
  drafted: number[],
  faces: number[],
): THREE.Vector3 {
  let bestD2 = Infinity;
  let bestShiftX = 0, bestShiftY = 0, bestShiftZ = 0;
  for (let f = 0; f < faces.length; f += 3) {
    const ia = faces[f] * 3, ib = faces[f + 1] * 3, ic = faces[f + 2] * 3;
    const ax = undrafted[ia], ay = undrafted[ia + 1], az = undrafted[ia + 2];
    const bx = undrafted[ib], by = undrafted[ib + 1], bz = undrafted[ib + 2];
    const cx = undrafted[ic], cy = undrafted[ic + 1], cz = undrafted[ic + 2];
    const abx = bx - ax, aby = by - ay, abz = bz - az;
    const acx = cx - ax, acy = cy - ay, acz = cz - az;
    const apx = pt.x - ax, apy = pt.y - ay, apz = pt.z - az;
    const d1 = abx * apx + aby * apy + abz * apz;
    const d2 = acx * apx + acy * apy + acz * apz;
    let u: number, v: number, w: number;
    if (d1 <= 0 && d2 <= 0) {
      u = 1; v = 0; w = 0;
    } else {
      const bpx = pt.x - bx, bpy = pt.y - by, bpz = pt.z - bz;
      const d3 = abx * bpx + aby * bpy + abz * bpz;
      const d4 = acx * bpx + acy * bpy + acz * bpz;
      if (d3 >= 0 && d4 <= d3) {
        u = 0; v = 1; w = 0;
      } else {
        const vc = d1 * d4 - d3 * d2;
        if (vc <= 0 && d1 >= 0 && d3 <= 0) {
          v = d1 / (d1 - d3 || 1); u = 1 - v; w = 0;
        } else {
          const cpx = pt.x - cx, cpy = pt.y - cy, cpz = pt.z - cz;
          const d5 = abx * cpx + aby * cpy + abz * cpz;
          const d6 = acx * cpx + acy * cpy + acz * cpz;
          if (d6 >= 0 && d5 <= d6) {
            u = 0; v = 0; w = 1;
          } else {
            const vb = d5 * d2 - d1 * d6;
            if (vb <= 0 && d2 >= 0 && d6 <= 0) {
              w = d2 / (d2 - d6 || 1); u = 1 - w; v = 0;
            } else {
              const va = d3 * d6 - d5 * d4;
              if (va <= 0 && (d4 - d3) >= 0 && (d5 - d6) >= 0) {
                w = (d4 - d3) / ((d4 - d3) + (d5 - d6) || 1); v = 1 - w; u = 0;
              } else {
                const denom = 1 / (va + vb + vc || 1);
                v = vb * denom; w = vc * denom; u = 1 - v - w;
              }
            }
          }
        }
      }
    }
    const qx = u * ax + v * bx + w * cx;
    const qy = u * ay + v * by + w * cy;
    const qz = u * az + v * bz + w * cz;
    const dist2 = (pt.x - qx) ** 2 + (pt.y - qy) ** 2 + (pt.z - qz) ** 2;
    if (dist2 < bestD2) {
      bestD2 = dist2;
      bestShiftX = u * (drafted[ia] - ax) + v * (drafted[ib] - bx) + w * (drafted[ic] - cx);
      bestShiftY = u * (drafted[ia + 1] - ay) + v * (drafted[ib + 1] - by) + w * (drafted[ic + 1] - cy);
      bestShiftZ = u * (drafted[ia + 2] - az) + v * (drafted[ib + 2] - bz) + w * (drafted[ic + 2] - cz);
    }
  }
  return new THREE.Vector3(pt.x + bestShiftX, pt.y + bestShiftY, pt.z + bestShiftZ);
}

/**
 * One body, drafted: its solid geoms as tapered meshes in its own frame, each
 * keeping the colour, mass and contact settings of the geom it came from.
 * Null when the body has nothing solid to draft.
 */
export function draftBodyGeoms(node: SceneNode, world: THREE.Matrix4, p: DraftParams): SceneGeom[] | null {
  const solids = bodySolids(node, world);
  if (solids.length === 0) return null;

  const toLocal = world.clone().invert();
  const v = new THREE.Vector3();
  const pull: CardinalPullDirection = p.pullDirection ?? '+z';
  return solids.map(({ geom, tris }) => {
    const inTris = pull === '+z' ? tris : rotateTrisToPullZ(tris, pull);
    const { positions: rotPos, faces, undraftedPositions: rotUndrafted } = draftTriangles(inTris, p);
    const positions = pull === '+z' ? rotPos : rotPos.slice();
    const undraftedPositions = pull === '+z' ? rotUndrafted : rotUndrafted.slice();
    if (pull !== '+z') {
      for (let i = 0; i + 2 < positions.length; i += 3) {
        const [wx, wy, wz] = fromPullZ(rotPos[i], rotPos[i + 1], rotPos[i + 2], pull);
        positions[i] = wx; positions[i + 1] = wy; positions[i + 2] = wz;
        const [ux, uy, uz] = fromPullZ(rotUndrafted[i], rotUndrafted[i + 1], rotUndrafted[i + 2], pull);
        undraftedPositions[i] = ux; undraftedPositions[i + 1] = uy; undraftedPositions[i + 2] = uz;
      }
    }
    const local = new Array<number>(positions.length);
    for (let i = 0; i < positions.length; i += 3) {
      v.set(positions[i], positions[i + 1], positions[i + 2]).applyMatrix4(toLocal);
      local[i] = +v.x.toFixed(9); local[i + 1] = +v.y.toFixed(9); local[i + 2] = +v.z.toFixed(9);
    }
    const geomToWorld = world.clone().multiply(getGeomFrame(geom).matrix);
    const geomToLocal = getGeomFrame(geom).matrix;
    const mapPoint = (pt: [number, number, number]): [number, number, number] => {
      const wp = new THREE.Vector3(pt[0], pt[1], pt[2]).applyMatrix4(geomToWorld);
      const shifted = shiftWorldPointByDraft(wp, undraftedPositions, positions, faces);
      shifted.applyMatrix4(toLocal);
      return [shifted.x, shifted.y, shifted.z];
    };
    const mapDir = (dir: [number, number, number]): [number, number, number] => {
      const d = new THREE.Vector3(dir[0], dir[1], dir[2]).transformDirection(geomToLocal);
      return [d.x, d.y, d.z];
    };
    const baked: SceneGeom = { ...geom };
    const rec = baked as unknown as Record<string, unknown>;
    for (const k of BUILD_FIELDS) delete rec[k];
    if (geom.textures?.length) {
      baked.textures = geom.textures.map((t) => ({
        ...t,
        seedAt: mapPoint(t.seedAt as [number, number, number]),
        seedNormal: t.seedNormal ? mapDir(t.seedNormal as [number, number, number]) : t.seedNormal,
      }));
    }
    if (geom.faceSplits?.length) {
      baked.faceSplits = geom.faceSplits.map((s) => ({
        ...s,
        at: mapPoint(s.at as [number, number, number]),
        normal: mapDir(s.normal as [number, number, number]),
        seeds: s.seeds.map((pt) => mapPoint(pt as [number, number, number])),
      }));
    }
    if (geom.csgDerived) {
      // A boolean's mesh hands colliding and weight to its colliders, which
      // are about to go. The baked mesh is the body now, so it takes both back:
      // the boolean's stated mass, or the source primitives' mass/density, plus
      // any physical/material properties that csgDerived omitted.
      delete baked.role;
      const mass = statedBooleanMass(node) ?? sourceMass(node);
      if (mass !== undefined) {
        baked.mass = mass;
      } else {
        delete baked.mass;
        const density = sourceDensity(node);
        if (density !== undefined) baked.density = density;
      }
      const template = authoredSolids(node)[0];
      if (template) {
        if (baked.friction === undefined && template.friction) baked.friction = [...template.friction];
        if (baked.condim === undefined && template.condim !== undefined) baked.condim = template.condim;
        if (baked.solref === undefined && template.solref) baked.solref = [...template.solref];
        if (baked.solimp === undefined && template.solimp) baked.solimp = [...template.solimp];
        if (baked.contype === undefined && template.contype !== undefined) baked.contype = template.contype;
        if (baked.conaffinity === undefined && template.conaffinity !== undefined) baked.conaffinity = template.conaffinity;
        if (baked.margin === undefined && template.margin !== undefined) baked.margin = template.margin;
        if (baked.gap === undefined && template.gap !== undefined) baked.gap = template.gap;
        if (baked.glow === undefined && template.glow !== undefined) baked.glow = template.glow;
        if (baked.dentYieldNs === undefined && template.dentYieldNs !== undefined) baked.dentYieldNs = template.dentYieldNs;
        if (baked.dentDepthPerNs === undefined && template.dentDepthPerNs !== undefined) baked.dentDepthPerNs = template.dentDepthPerNs;
        if (baked.dentRadius === undefined && template.dentRadius !== undefined) baked.dentRadius = template.dentRadius;
        if (baked.dentMaxDepth === undefined && template.dentMaxDepth !== undefined) baked.dentMaxDepth = template.dentMaxDepth;
        if (baked.pierceImpulseNs === undefined && template.pierceImpulseNs !== undefined) baked.pierceImpulseNs = template.pierceImpulseNs;
        if (baked.deformCollision === undefined && template.deformCollision !== undefined) baked.deformCollision = template.deformCollision;
      }
    }
    baked.type = 'mesh';
    baked.dynamic = true;
    baked.size = [1];
    baked.pos = [0, 0, 0];
    baked.renderVertices = local;
    baked.vertices = zupToYupFlat(local);
    baked.faces = faces;
    return baked;
  });
}

/**
 * Bakes draft into every prepped body of `scene`, in place. Bodies that are
 * not in `originals` (left out of prep) are left alone. Returns the ids drafted.
 */
export function bakeDraftInto(scene: SceneGraph, prep: CastPrep, p: DraftParams): string[] {
  const drafted: string[] = [];
  for (const { node, world } of eachBody(scene)) {
    const entry = prep.originals[node.id];
    if (!entry) continue;
    if (!draftBodyInPlace(node, world, p)) continue;
    entry.signature = shapeSignature(node);
    drafted.push(node.id);
  }
  return drafted;
}

/** Bakes draft into one body, in place: its solid geoms become tapered meshes. False when it has nothing solid. */
function draftBodyInPlace(node: SceneNode, world: THREE.Matrix4, p: DraftParams): boolean {
  const geoms = draftBodyGeoms(node, world, p);
  if (!geoms) return false;
  // Visual-only geoms (labels, trim) are not cast and are carried over as they are.
  const decor = resolveCsgGeoms(node, 'render').filter(isDecor);
  // Off with everything that would rebuild the body from its old recipe —
  // its roundings, its boolean, its generator — and on with the mesh.
  const rec = node as unknown as Record<string, unknown>;
  for (const k of SHAPE_KEYS) delete rec[k];
  node.geoms = [...geoms, ...decor];
  return true;
}

export interface AddDraftResult {
  drafted: { id: string; name: string }[];
  skipped: { name: string; reason: string }[];
  /** World Z of the plane the walls lean from: the lowest point of what was drafted, metres. */
  partingZ: number;
}

/**
 * Add Draft: tapers the given bodies (children included) in place, to pull
 * straight up along the scene's Z as they stand, from a plane through their
 * lowest point. 'add' keeps the tops as modelled and grows the walls toward
 * the base; 'remove' keeps the base and shrinks the walls toward the top.
 * The bodies are drafted together, so a part made of several stays one shape.
 */
export function addDraftToBodies(
  scene: SceneGraph,
  ids: readonly string[],
  deg: number,
  mode: 'add' | 'remove' | 'centre',
  opts?: { partingFromBaseMm?: number; pullDirection?: CardinalPullDirection },
): AddDraftResult {
  const pull: CardinalPullDirection = opts?.pullDirection ?? '+z';
  const wanted = new Set(ids);
  const targets: { node: SceneNode; world: THREE.Matrix4 }[] = [];
  const skipped: AddDraftResult['skipped'] = [];
  const walk = (list: SceneNode[], parent: THREE.Matrix4 | undefined, inside: boolean) => {
    for (const node of list || []) {
      const world = getNodeWorldTransform(node, parent);
      const take = inside || wanted.has(node.id);
      if (take) {
        const why = whyNotPrepped(node, world);
        if (!why) targets.push({ node, world });
        else if (bodySolids(node, world).length > 0) skipped.push({ name: node.name, reason: why });
      }
      walk(node.children || [], world, take);
    }
  };
  walk(scene.nodes, undefined, false);
  let minPullZ = Infinity;
  let maxPullZ = -Infinity;
  for (const { node, world } of targets) {
    for (const s of bodySolids(node, world)) {
      for (let i = 0; i + 2 < s.tris.length; i += 3) {
        const z = pull === '+z' ? s.tris[i + 2] : toPullZ(s.tris[i], s.tris[i + 1], s.tris[i + 2], pull)[2];
        if (z < minPullZ) minPullZ = z;
        if (z > maxPullZ) maxPullZ = z;
      }
    }
  }
  const drafted: AddDraftResult['drafted'] = [];
  if (!Number.isFinite(minPullZ) || !(deg > 0)) return { drafted, skipped, partingZ: Number.isFinite(minPullZ) ? minPullZ : 0 };
  const rawPartingZ = opts?.partingFromBaseMm !== undefined && Number.isFinite(opts.partingFromBaseMm)
    ? minPullZ + opts.partingFromBaseMm / 1000
    : minPullZ;
  const partingZ = Math.max(minPullZ, Math.min(maxPullZ, rawPartingZ));
  // Children are drafted in their own frames, so a parent's new geoms do not
  // move them; worlds were taken before anything changed.
  for (const { node, world } of targets) {
    if (draftBodyInPlace(node, world, { deg, mode, partingZ, pullDirection: pull })) drafted.push({ id: node.id, name: node.name });
  }
  return { drafted, skipped, partingZ };
}

/**
 * Takes prep off `scene`, in place: each body whose shape is still what prep
 * left gets its originals back. A body changed since is left as it is, and
 * named in `kept`.
 */
export function unprepScene(scene: SceneGraph): { restored: string[]; kept: { id: string; name: string }[] } {
  const prep = scene.castPrep;
  const restored: string[] = [];
  const kept: { id: string; name: string }[] = [];
  if (!prep) return { restored, kept };
  for (const { node } of eachBody(scene)) {
    const entry = prep.originals[node.id];
    if (!entry) continue;
    if (shapeSignature(node) !== entry.signature) {
      kept.push({ id: node.id, name: node.name });
      continue;
    }
    restoreShape(node, entry.shape);
    restored.push(node.id);
  }
  delete scene.castPrep;
  return { restored, kept };
}

/** Signed volume ×6 of an indexed mesh: positive when it is wound outward. */
export function indexedSignedVolume(positions: number[], faces: number[]): number {
  let v = 0;
  for (let f = 0; f < faces.length; f += 3) {
    const a = faces[f] * 3, b = faces[f + 1] * 3, c = faces[f + 2] * 3;
    v += positions[a] * (positions[b + 1] * positions[c + 2] - positions[b + 2] * positions[c + 1])
      - positions[a + 1] * (positions[b] * positions[c + 2] - positions[b + 2] * positions[c])
      + positions[a + 2] * (positions[b] * positions[c + 1] - positions[b + 1] * positions[c]);
  }
  return v;
}

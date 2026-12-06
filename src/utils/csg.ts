// Boolean modifiers ("CSG") for primitive bodies.
//
// A body whose node has csgEnabled is no longer a bag of independent solids —
// its geoms become a small CSG program: positives are unioned, geoms marked
// csg:'difference' are cut out, csg:'intersection' geoms intersect. So one
// ellipsoid with a smaller piercing ellipsoid marked negative is a ring.
//
// Evaluation reuses the OpenSCAD pipeline that already exists for hand-written
// scad bodies (src/utils/openscad.ts -> the worker pool): we emit an equivalent
// .scad program from the primitives and compile it to a mesh. The primitives
// stay the source of truth — the mesh is a derived artefact, regenerated
// whenever a size, position or operator changes.
//
// COLLISION is the part that needs care. MuJoCo takes the CONVEX HULL of every
// mesh geom, so a subtracted hole simply does not exist for contact: a ring
// would collide as a solid disc. Three answers, chosen per body:
//
//   'primitives' — the boolean mesh is visual only (role:'visual', contype 0)
//                  and the positive source primitives are the colliders. Exact
//                  convex collision, but holes are solid.
//   'decompose'  — slice the boolean mesh into N angular sectors about the hole
//                  axis and emit one convex collider per sector. The hole
//                  survives (each sector's hull spans a chord of the inner
//                  surface, intruding by only inner*(1-cos(pi/N)) — 1.9% at
//                  N=16), and every collider is genuinely convex, so MuJoCo's
//                  hulling is a no-op. Same trick generateCurveGeoms uses to
//                  keep a concave track concave.
//   'hull'       — one mesh geom that both draws and collides, i.e. collides as
//                  the filled hull. Cheapest, occasionally what you want.
//
// A general convex decomposition (V-HACD) would subsume 'decompose' for shapes
// that aren't rings; nothing here precludes adding it as a fourth mode.

import * as THREE from 'three';
import { ConvexHull } from 'three/examples/jsm/math/ConvexHull.js';
import type { CollisionMode, SceneGeom, SceneNode } from '../types/scene';
import { PairMemo } from './arrayMemo';
import { edgeRoundSolids, hasEdgeRounds } from './edgeRound';
import { analyzeMesh } from './meshIntegrity';
import { circleSegments } from './geom';
import { checkMeshInertia } from './meshInertiaCheck';
import { dropCollapsedTriangles } from './meshTidy';
// NOTE: ./openscad is imported lazily inside evaluateNodeCsg, not here. It
// reaches the Zustand store (for the compile counter), which reaches the physics
// worker client and the MuJoCo wasm glue — so a static import would drag the
// entire app into anything that only wants the geometry helpers in this file,
// and make them untestable outside a browser.

export const CSG_DEFAULT_SECTORS = 16;
export const CSG_DEFAULT_FN = 32;

/**
 * Facets round a boolean's curved primitive. A geom's own `facets` wins, then
 * the body's `csgFn`; left to itself it follows the radius (circleSegments,
 * 32 to 96), so a 100 mm bore is as round as a 5 mm one and a small hole
 * costs no more than it did.
 */
export function csgFacets(geom: SceneGeom, radius: number, fn?: number, max = 96): number {
  if (geom.facets && geom.facets >= 3) return Math.round(geom.facets);
  if (fn && fn >= 3) return Math.round(fn);
  return circleSegments(radius, CSG_DEFAULT_FN, max);
}

/** A sphere's facets grow as the square of its $fn, so round ones stop at 64. */
const SPHERE_FN_MAX = 64;

/**
 * How this body wants to collide.
 *
 * `node.collision` is the field; `node.csgCollision` is what boolean bodies used
 * to say before the same question was asked of every mesh body. Reading both
 * here, in one place, is what lets every existing preset, save and share link
 * keep its exact behaviour without being migrated: nothing writes csgCollision
 * any more, and nothing else reads it.
 *
 * 'decompose' is the old 'decompose' — for a boolean body that still means the
 * angular sector slice about a hole axis, which is the better answer when there
 * IS a hole axis. See decompositionVerdict in utils/convexDecomposition.ts.
 */
export function collisionModeOf(node: SceneNode): CollisionMode {
  if (node.collision) return node.collision;
  return node.csgCollision ?? 'auto';
}

// ---------------------------------------------------------------------------
// Coordinate spaces
//
// Geom pos/quat and OpenSCAD are both Z-up, so the emitted program is authored
// directly in the body's MuJoCo frame with no conversion. Only the stored
// vertex arrays differ: SceneGeom.vertices is Three.js Y-up (mjcf.ts swaps it
// back when emitting <mesh>), SceneGeom.renderVertices is Z-up.
// ---------------------------------------------------------------------------

const zupToYup = (v: number[]): number[] => [v[0], v[2], -v[1]];

// ---------------------------------------------------------------------------
// Transforms
// ---------------------------------------------------------------------------

// MuJoCo's default eulerseq is "xyz" applied in the rotating frame, i.e.
// R = Rx * Ry * Rz, in degrees (no <compiler> element = angle="degree").
function eulerDegToMatrix(e: number[]): THREE.Matrix4 {
  const rx = new THREE.Matrix4().makeRotationX((e[0] || 0) * THREE.MathUtils.DEG2RAD);
  const ry = new THREE.Matrix4().makeRotationY((e[1] || 0) * THREE.MathUtils.DEG2RAD);
  const rz = new THREE.Matrix4().makeRotationZ((e[2] || 0) * THREE.MathUtils.DEG2RAD);
  return rx.multiply(ry).multiply(rz);
}

// MuJoCo quats are [w, x, y, z]; THREE.Quaternion is (x, y, z, w).
function quatToMatrix(q: number[]): THREE.Matrix4 {
  const t = new THREE.Quaternion(q[1] || 0, q[2] || 0, q[3] || 0, q[0] ?? 1).normalize();
  return new THREE.Matrix4().makeRotationFromQuaternion(t);
}

export function geomMatrixOf(geom: SceneGeom): THREE.Matrix4 {
  return geomMatrix(geom);
}

function geomMatrix(geom: SceneGeom): THREE.Matrix4 {
  const m = geom.quat
    ? quatToMatrix(geom.quat)
    : geom.euler
      ? eulerDegToMatrix(geom.euler)
      : new THREE.Matrix4();
  const p = geom.pos || [0, 0, 0];
  m.setPosition(p[0] || 0, p[1] || 0, p[2] || 0);
  return m;
}

// capsule/cylinder geoms may be authored as fromto (two endpoints) instead of
// pos+size[1]. Reduce that to the centre, the rotation taking local +Z onto the
// axis, and the half-length — the form the scad emitter wants.
export function fromtoFrame(fromto: number[]): { matrix: THREE.Matrix4; halfLen: number } {
  const a = new THREE.Vector3(fromto[0], fromto[1], fromto[2]);
  const b = new THREE.Vector3(fromto[3], fromto[4], fromto[5]);
  const dir = new THREE.Vector3().subVectors(b, a);
  const halfLen = dir.length() / 2;
  const mid = new THREE.Vector3().addVectors(a, b).multiplyScalar(0.5);
  const q = new THREE.Quaternion();
  if (halfLen > 1e-9) q.setFromUnitVectors(new THREE.Vector3(0, 0, 1), dir.clone().normalize());
  const m = new THREE.Matrix4().makeRotationFromQuaternion(q);
  m.setPosition(mid);
  return { matrix: m, halfLen };
}

const fmt = (n: number) => (Number.isFinite(n) ? +n.toFixed(6) : 0);

function multmatrixWrap(m: THREE.Matrix4, inner: string, indent: string): string {
  const e = m.elements; // column-major
  const rows = [
    [e[0], e[4], e[8], e[12]],
    [e[1], e[5], e[9], e[13]],
    [e[2], e[6], e[10], e[14]],
    [0, 0, 0, 1],
  ];
  const isIdentity = rows.every((r, i) => r.every((v, j) => Math.abs(v - (i === j ? 1 : 0)) < 1e-9));
  if (isIdentity) return `${indent}${inner}`;
  const mat = rows.map(r => `[${r.map(fmt).join(', ')}]`).join(', ');
  return `${indent}multmatrix([${mat}]) ${inner}`;
}

// ---------------------------------------------------------------------------
// Primitive -> OpenSCAD
// ---------------------------------------------------------------------------

/**
 * Emits a single primitive geom as an OpenSCAD solid, positioned and oriented in
 * the body frame. Returns null for geoms with no solid volume (planes) or
 * unusable mesh data.
 *
 * Sizes follow MuJoCo's conventions: box size is HALF-extents, cylinder and
 * capsule are [radius, half-length] along local Z, ellipsoid is three radii.
 */
/**
 * Slices of extrusion per turn of thread, and points around the profile.
 *
 * Each slice is one layer of the twisted polygon, so the cutter has
 * slices × points vertices. With the Manifold engine (see scadWorker.ts) an
 * M6 through 100 mm — 110 turns, 56k vertices at these settings — evaluates
 * in a fifth of a second, so the numbers are chosen for how the thread looks:
 * sixteen layers per turn keeps the flank a smooth helix, thirty-two points
 * matches the app's default $fn. THREAD_MAX_SLICES still caps the absurd
 * case — a 0.2 mm pitch through a metre — by thinning the layers rather than
 * refusing, down to THREAD_MIN_SLICES_PER_TURN.
 */
export const THREAD_SLICES_PER_TURN = 16;
export const THREAD_MIN_SLICES_PER_TURN = 4;
export const THREAD_MAX_SLICES = 8000;
export const THREAD_PROFILE_POINTS = 32;

/** Layers for a cutter of this many turns, under the cap. */
export function threadSlices(turns: number): number {
  const wanted = turns * THREAD_SLICES_PER_TURN;
  const perTurn = wanted <= THREAD_MAX_SLICES
    ? THREAD_SLICES_PER_TURN
    : Math.max(THREAD_MIN_SLICES_PER_TURN, Math.floor(THREAD_MAX_SLICES / turns));
  return Math.max(4, Math.ceil(turns * perTurn));
}

/**
 * Radial depth of an ISO metric thread as a multiple of its pitch: 5/8 of the
 * fundamental triangle height H = 0.866 P. This is the depth of the INTERNAL
 * thread — the one a tapped hole has — so the minor diameter of the hole is
 * D − 2 × 0.5413 P, which for M6 × 1 is 4.917 mm, the tables' 4.917.
 */
export const THREAD_DEPTH_PER_PITCH = 0.541266;

/**
 * The EXTERNAL thread's depth, 17/24 H: a bolt's root is cut deeper than the
 * nut's crest reaches, so the two clear there. M6 × 1's minor diameter is
 * 6 − 2 × 0.6134 = 4.773 mm, the tables' d3.
 */
export const THREAD_EXTERNAL_DEPTH_PER_PITCH = 0.613435;

/**
 * The cross-section of a single-start 60° thread, as a polygon.
 *
 * The trick, and why a thread costs one linear_extrude rather than a sweep:
 * cut a helical thread square to its axis and the section is a shape whose
 * radius varies with angle exactly as the thread's profile varies with height,
 * one pitch per turn. Extrude that shape and twist it a full turn per pitch,
 * and every layer sits where the helix puts it. The section is exact for any
 * profile that is a function of axial position, which a V thread is.
 *
 * The profile over one pitch, in fractions of the pitch: a crest flat of 1/8
 * at the major radius, a flank, a root flat at the minor radius, and the other
 * flank. Both flanks are 60° — a drop of `depth` over depth × tan 30° of
 * travel — so a deeper thread has a narrower root: 1/4 of the pitch at the
 * internal depth (the ISO basic form), 1/6 at the external one.
 *
 * Points go anticlockwise from angle 0, which is what polygon() wants.
 */
export function threadProfile(
  majorRadius: number,
  pitch: number,
  segments: number = THREAD_PROFILE_POINTS,
  depthPerPitch: number = THREAD_DEPTH_PER_PITCH,
): [number, number][] {
  const depth = depthPerPitch * pitch;
  const minor = Math.max(1e-6, majorRadius - depth);
  const flank = depthPerPitch / Math.sqrt(3);
  const rootEnd = 1 - flank;
  const radiusAt = (t: number): number => {
    // t is the fraction of one pitch, 0..1, taken from the angle.
    if (t < 1 / 8) return majorRadius;
    if (t < 1 / 8 + flank) return majorRadius - depth * ((t - 1 / 8) / flank);
    if (t < rootEnd) return minor;
    return minor + depth * ((t - rootEnd) / flank);
  };
  const pts: [number, number][] = [];
  for (let i = 0; i < segments; i++) {
    const t = i / segments;
    const r = radiusAt(t);
    const a = t * 2 * Math.PI;
    pts.push([fmt(r * Math.cos(a)), fmt(r * Math.sin(a))]);
  }
  return pts;
}

export function primitiveToScad(geom: SceneGeom, fn?: number, indent = '  '): string | null {
  const s = geom.size || [];
  let matrix = geomMatrix(geom);
  let body: string;

  switch (geom.type) {
    case 'sphere':
      body = `sphere(r=${fmt(s[0] ?? 0.1)}, $fn=${csgFacets(geom, s[0] ?? 0.1, fn, SPHERE_FN_MAX)});`;
      break;
    case 'box':
      body = `cube([${fmt((s[0] ?? 0.1) * 2)}, ${fmt((s[1] ?? s[0] ?? 0.1) * 2)}, ${fmt((s[2] ?? s[0] ?? 0.1) * 2)}], center=true);`;
      break;
    case 'ellipsoid':
      body = `scale([${fmt(s[0] ?? 0.1)}, ${fmt(s[1] ?? s[0] ?? 0.1)}, ${fmt(s[2] ?? s[0] ?? 0.1)}]) sphere(r=1, $fn=${csgFacets(geom, Math.max(s[0] ?? 0.1, s[1] ?? s[0] ?? 0.1, s[2] ?? s[0] ?? 0.1), fn, SPHERE_FN_MAX)});`;
      break;
    case 'cylinder': {
      let halfLen = s[1] ?? s[0] ?? 0.1;
      if (geom.fromto && geom.fromto.length >= 6) {
        const f = fromtoFrame(geom.fromto);
        matrix = f.matrix;
        halfLen = f.halfLen;
      }
      const pitch = geom.thread?.pitch;
      if (pitch && pitch > 0) {
        // A tapped hole's cutter is the bolt's own form at nominal size, and a
        // rod is the bolt, cut deeper at the root; the fit opens the one and
        // slims the other. OpenSCAD's twist turns clockwise as it goes up, so
        // a negative twist is what climbs the way a right-hand thread does.
        const hole = geom.csg === 'difference';
        const fit = Math.max(0, geom.thread?.fit ?? 0);
        const major = Math.max(1e-6, (s[0] ?? 0.1) + (hole ? fit / 2 : -fit / 2));
        const length = halfLen * 2;
        const turns = length / pitch;
        const profile = threadProfile(
          major, pitch, Math.min(csgFacets({ ...geom, facets: undefined }, major, fn), THREAD_PROFILE_POINTS),
          hole ? THREAD_DEPTH_PER_PITCH : THREAD_EXTERNAL_DEPTH_PER_PITCH,
        ).map(([x, y]) => `[${x},${y}]`).join(',');
        const twist = (geom.thread?.left ? 360 : -360) * turns;
        body = `linear_extrude(height=${fmt(length)}, center=true, twist=${fmt(twist)}, slices=${threadSlices(turns)}, convexity=10) polygon([${profile}]);`;
      } else {
        const $fn = csgFacets(geom, s[0] ?? 0.1, fn);
        body = `cylinder(h=${fmt(halfLen * 2)}, r=${fmt(s[0] ?? 0.1)}, center=true, $fn=${$fn});`;
        const inner = geom.ringInner;
        if (inner && inner > 0 && inner < (s[0] ?? 0.1)) {
          // A ring: an O-ring groove's cutter. The core is longer than the
          // ring, so the two never share an end face.
          body = `difference() { ${body} cylinder(h=${fmt(halfLen * 2 + 0.002)}, r=${fmt(inner)}, center=true, $fn=${$fn}); }`;
        }
      }
      break;
    }
    case 'capsule': {
      let halfLen = s[1] ?? 0.1;
      if (geom.fromto && geom.fromto.length >= 6) {
        const f = fromtoFrame(geom.fromto);
        matrix = f.matrix;
        halfLen = f.halfLen;
      }
      const r = fmt(s[0] ?? 0.05);
      // hull() of the two end spheres is exactly a capsule, and it keeps the
      // result a single closed solid (unlike cylinder + two spheres unioned).
      const capFn = csgFacets(geom, s[0] ?? 0.05, fn, SPHERE_FN_MAX);
      body = `hull() { translate([0, 0, ${fmt(-halfLen)}]) sphere(r=${r}, $fn=${capFn}); translate([0, 0, ${fmt(halfLen)}]) sphere(r=${r}, $fn=${capFn}); }`;
      break;
    }
    case 'mesh': {
      // Prefer renderVertices: already Z-up, same space as everything else here.
      const zup = geom.renderVertices ?? (geom.vertices ? yupArrayToZup(geom.vertices) : null);
      if (!zup || !geom.faces || geom.faces.length === 0) return null;
      // A mesh can hold several closed shells pushed into one another — the
      // lattice bracket's gusset is a separate box buried in its plates. One
      // polyhedron of both is not a solid OpenSCAD will merge: the overlap
      // stays, the buried faces stay, and every boolean on the part (a cut, a
      // rounded edge) meets surfaces that are inside it. Each shell goes in as
      // its own polyhedron and the union merges them.
      const polyhedra = meshShells(zup, geom.faces).map(({ points, faces }) => {
        const pts: string[] = [];
        for (let i = 0; i < points.length; i += 3) pts.push(`[${fmt(points[i])},${fmt(points[i + 1])},${fmt(points[i + 2])}]`);
        const tris: string[] = [];
        // OpenSCAD wants each face wound CLOCKWISE seen from outside; ours are CCW.
        for (let i = 0; i < faces.length; i += 3) tris.push(`[${faces[i + 2]},${faces[i + 1]},${faces[i]}]`);
        return `polyhedron(points=[${pts.join(',')}], faces=[${tris.join(',')}], convexity=4);`;
      });
      body = polyhedra.length === 1 ? polyhedra[0] : `union() { ${polyhedra.join(' ')} }`;
      break;
    }
    default:
      return null; // plane, or anything with no volume
  }

  return multmatrixWrap(matrix, body, indent);
}

/**
 * The closed pieces of a mesh, each with its own points and re-numbered faces.
 * Connected by position rather than by index, since a mesh may repeat a point
 * along a crease. Memoised on the arrays: every compile of the body asks.
 */
const shellMemo = new PairMemo<{ points: number[]; faces: number[] }[]>();
export function meshShells(points: number[], faces: number[]): { points: number[]; faces: number[] }[] {
  return shellMemo.get(points, faces, () => splitShells(points, faces));
}

function splitShells(points: number[], faces: number[]): { points: number[]; faces: number[] }[] {
  const count = points.length / 3;
  const weld: number[] = new Array(count);
  const seen = new Map<string, number>();
  for (let i = 0; i < count; i++) {
    const key = `${Math.round(points[3 * i] * 1e9)},${Math.round(points[3 * i + 1] * 1e9)},${Math.round(points[3 * i + 2] * 1e9)}`;
    const at = seen.get(key);
    if (at === undefined) { seen.set(key, i); weld[i] = i; } else weld[i] = at;
  }
  const parent = Array.from({ length: count }, (_, i) => i);
  const find = (i: number): number => {
    while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; }
    return i;
  };
  for (let t = 0; t + 2 < faces.length; t += 3) {
    const a = find(weld[faces[t]]);
    parent[find(weld[faces[t + 1]])] = a;
    parent[find(weld[faces[t + 2]])] = a;
  }
  const byRoot = new Map<number, number[]>();
  for (let t = 0; t + 2 < faces.length; t += 3) {
    const root = find(weld[faces[t]]);
    const list = byRoot.get(root);
    if (list) list.push(t); else byRoot.set(root, [t]);
  }
  if (byRoot.size <= 1) return [{ points, faces }];
  return [...byRoot.values()].map((tris) => {
    const remap = new Map<number, number>();
    const outPoints: number[] = [];
    const outFaces: number[] = [];
    for (const t of tris) {
      for (let k = 0; k < 3; k++) {
        const v = faces[t + k];
        let n = remap.get(v);
        if (n === undefined) {
          n = outPoints.length / 3;
          remap.set(v, n);
          outPoints.push(points[3 * v], points[3 * v + 1], points[3 * v + 2]);
        }
        outFaces.push(n);
      }
    }
    return { points: outPoints, faces: outFaces };
  });
}

function yupArrayToZup(v: number[]): number[] {
  const out: number[] = [];
  for (let i = 0; i < v.length; i += 3) out.push(v[i], -v[i + 2], v[i + 1]);
  return out;
}

/** The geoms a CSG node was authored from, i.e. everything not generated by us. */
export function csgSourceGeoms(node: SceneNode): SceneGeom[] {
  return (node.geoms || []).filter(g => !g.csgDerived);
}

export function csgDerivedGeoms(node: SceneNode): SceneGeom[] {
  return (node.geoms || []).filter(g => !!g.csgDerived);
}

const isNegative = (g: SceneGeom) => g.csg === 'difference';
const isIntersect = (g: SceneGeom) => g.csg === 'intersection';
const isPositive = (g: SceneGeom) => (!g.csg || g.csg === 'union') && g.role !== 'visual';
const isThreaded = (g: SceneGeom) => g.type === 'cylinder' && (g.thread?.pitch ?? 0) > 0;

/**
 * True if this node's geoms actually describe a boolean — i.e. there is
 * something to subtract or intersect, and something to subtract it from.
 * A csgEnabled node with only positives needs no CSG at all.
 */
export function hasBooleanOps(node: SceneNode): boolean {
  const src = csgSourceGeoms(node);
  const pos = src.filter(isPositive);
  // A rounded or bevelled edge is a boolean too: see utils/edgeRound.ts.
  // A boss is a boolean too. Left uncompiled it is a shape of its own beside
  // the part: weighed by its own volume rather than sharing the body's mass,
  // and drawn and collided as a separate piece.
  const isBoss = (g: SceneGeom) => g.csg === 'union' && !!g.cutNormal;
  // So is a threaded rod: MuJoCo has no helix, only the plain cylinder.
  const isRod = (g: SceneGeom) => isPositive(g) && isThreaded(g);
  return pos.length > 0 && (src.some(g => isNegative(g) || isIntersect(g) || isBoss(g) || isRod(g)) || hasEdgeRounds(node));
}

/**
 * Emits the whole body as one OpenSCAD program, or null if there's no boolean
 * to evaluate. Order of operations: intersect the union of positives, then
 * subtract the negatives.
 */
export function csgProgram(node: SceneNode, options: { rounds?: boolean; always?: boolean } = {}): string | null {
  const { rounds = true, always = false } = options;
  if (!always && !hasBooleanOps(node)) return null;
  const fn = node.csgFn;
  const src = csgSourceGeoms(node);

  const emit = (geoms: SceneGeom[], indent: string) =>
    geoms.map(g => primitiveToScad(g, fn, indent)).filter(Boolean).join('\n');

  // The source is shown to the user in the properties panel, so it's worth
  // indenting properly: each wrapper re-indents the block it encloses.
  const reindent = (block: string) => block.split('\n').map(l => `  ${l}`).join('\n');

  // Emitted at column 0; each enclosing wrapper below re-indents what it wraps.
  const ordered = src.filter(g => isPositive(g) || isIntersect(g) || isNegative(g));
  const firstNonPos = ordered.findIndex(g => !isPositive(g));
  const hasPostCutUnion = firstNonPos >= 0 && ordered.slice(firstNonPos).some(isPositive);

  let body: string;
  if (!hasPostCutUnion) {
    const posList = src.filter(isPositive);
    const positives = emit(posList, '');
    if (!positives.trim()) return null;

    body = posList.length > 1 ? `union() {\n${reindent(positives)}\n}` : positives;

    const intersects = src.filter(isIntersect);
    if (intersects.length > 0) {
      body = `intersection() {\n${reindent(body)}\n${emit(intersects, '  ')}\n}`;
    }

    const negatives = src.filter(isNegative);
    if (negatives.length > 0) {
      body = `difference() {\n${reindent(body)}\n${emit(negatives, '  ')}\n}`;
    }
  } else {
    // Fold sequentially in authored order so a union added after a cavity
    // subtraction (e.g. an insert_boss or standoff standing on an enclosure
    // floor) is not erased by the earlier difference cutter.
    type OpKind = 'union' | 'intersection' | 'difference';
    const opOf = (g: SceneGeom): OpKind => (isNegative(g) ? 'difference' : isIntersect(g) ? 'intersection' : 'union');
    const runs: { op: OpKind; geoms: SceneGeom[] }[] = [];
    for (const g of ordered) {
      const op = opOf(g);
      const last = runs[runs.length - 1];
      if (last && last.op === op) last.geoms.push(g);
      else runs.push({ op, geoms: [g] });
    }
    let acc = '';
    for (const run of runs) {
      const emitted = emit(run.geoms, acc ? '  ' : '');
      if (!emitted.trim()) continue;
      if (!acc) {
        if (run.op !== 'union') continue;
        acc = run.geoms.length > 1 ? `union() {\n${reindent(emitted)}\n}` : emitted;
      } else {
        acc = `${run.op}() {\n${reindent(acc)}\n${emitted}\n}`;
      }
    }
    if (!acc.trim()) return null;
    body = acc;
  }

  // Edges are rounded last, on the finished shape: they were picked on it,
  // holes and all. Fillers (inside corners) go on before cutters come off, so
  // a filler can never put back material a cutter took.
  if (rounds) {
    const { cutters, fillers } = edgeRoundSolids(node.edgeRounds, fn ?? CSG_DEFAULT_FN);
    if (fillers.length > 0) body = `union() {\n${reindent(body)}\n${fillers.map(f => `  ${f}`).join('\n')}\n}`;
    if (cutters.length > 0) body = `difference() {\n${reindent(body)}\n${cutters.map(c => `  ${c}`).join('\n')}\n}`;
  }

  return `// Generated from ${node.name || node.id}'s primitives — edit the shapes, not this.\n${body}\n`;
}

/**
 * The program with its mesh literals stood down to a one-line note.
 *
 * A lattice body's polyhedron runs to tens of thousands of numbers. It has to
 * be in the source that goes to OpenSCAD, and it must not be in the source that
 * goes on the node: that string is shown in the inspector, kept in undo history
 * and written into every save of the document. The interesting half of the
 * program — what is being cut out of what — is the half that survives here.
 */
export function scadForDisplay(scad: string): string {
  return scad.replace(
    /polyhedron\(points=\[([\s\S]*?)\], faces=\[([\s\S]*?)\], convexity=4\);/g,
    (_match, points: string, faces: string) => {
      const count = (text: string) => (text.match(/\[/g) || []).length;
      return `polyhedron(/* the modelled mesh: ${count(points)} points, ${count(faces)} triangles */);`;
    },
  );
}
// ---------------------------------------------------------------------------
// Cuts
// ---------------------------------------------------------------------------
//
// A cut is an ordinary negative primitive. What makes it worth a section of its
// own is that the numbers a person means are not the numbers a primitive is
// made of: "6 mm across, 10 mm into that face" becomes a 12 mm cylinder centred
// 16 mm up and turned to match, and nobody should be doing that conversion in
// their head.
//
// A cut is therefore stated as three things:
//
//   cutNormal — the OUTWARD direction of the surface it enters. Any direction,
//               not one of six. A lattice vertex is three integers, but a face
//               joining any three of them can point anywhere, and a bevelled or
//               smoothed or imported surface certainly does. Snapping that to
//               the nearest axis gives a hole that is not perpendicular to the
//               face it was asked for, quietly.
//   cutAt     — the point on that surface the hole is centred on.
//   cutDepth  — how far into the material, from there. 0 goes right through.
//
// Everything the primitive is actually made of — position, length, orientation
// — is derived from those by cutGeometry, and re-derived whenever the part
// changes by reconcileCuts.
//
// The millimetre or two the cutter is longer than the hole is not an optional
// nicety. A negative that stops exactly flush with the surface leaves two
// coincident faces, and a boolean of two coincident faces is not reliably a
// solid — it is the classic way to get a mesh with its hole in the wrong sense.
// So the cutter always breaks out past the surface, and the depth still
// measures from the surface, because that is the depth of the hole.

/** Where a ray met a surface: how far along it, and which way that surface faces. */
export interface SurfaceHit {
  /** Distance along the ray's direction vector. */
  t: number;
  /** Outward unit normal in the body frame. */
  normal: number[];
}

/** A place a cut can go: a point on the part, and the way the part faces there. */
export interface CutSpot {
  at: number[];
  normal: number[];
}

/**
 * How far a cutter pokes out past the surface it enters.
 *
 * A proportion of the part, with a floor a long way under it. 2% of a 40 mm
 * block is over a millimetre: far more than any tolerance needs, and still
 * small enough that the red outline reads as belonging to the part rather than
 * skewering it. A fixed distance cannot do both jobs — a millimetre is
 * invisible on a 2 m beam and half the model on a 2 mm one — and the floor is
 * only there so that something microscopic still gets a gap it cannot round
 * away.
 *
 * Measured on the part's diagonal rather than on one axis, because a cut no
 * longer runs along an axis and the overshoot should not change when you turn
 * the hole.
 */
function cutOvershoot(node: SceneNode): number {
  // Measured on the part WITHOUT its bosses. A boss's own length includes the
  // overshoot, so counting it here fed a boss back into itself: it changed
  // length the first time it was rebuilt after it moved, and only settled on
  // the second.
  const bounds = sourcePositiveBounds({
    ...node,
    geoms: (node.geoms || []).filter(g => !(g.csg === 'union' && g.cutNormal)),
  });
  if (!bounds) return 0.001;
  const diagonal = Math.hypot(
    bounds.max[0] - bounds.min[0],
    bounds.max[1] - bounds.min[1],
    bounds.max[2] - bounds.min[2],
  );
  return Math.max(0.0001, diagonal * 0.02);
}

// ---------------------------------------------------------------------------
// Where the surface actually is
// ---------------------------------------------------------------------------
//
// A cut's depth has to be measured from the material, not from a bounding box.
// The two are the same on a cube and nowhere else: on a dome the box only
// touches at the pole, so a hole off to one side would come out shallower than
// the number typed; on an L-bracket the box's lid is the top of the TALL arm,
// and a hole over the low arm would be measured from a plane hanging in the air
// above it — if the step were deeper than the hole, the cutter would never
// reach the material and the hole would silently not happen.
//
// So the surface is found by casting a ray and taking the first thing it meets.
// Under the middle of the hole, which is the rule a person would state: a
// counterbore on a slope is measured at its centre.

/** Möller–Trumbore, returning the ray parameter or null. */
function rayTriangle(
  origin: THREE.Vector3, dir: THREE.Vector3,
  a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3,
): number | null {
  const e1 = b.clone().sub(a);
  const e2 = c.clone().sub(a);
  const p = dir.clone().cross(e2);
  const det = e1.dot(p);
  if (Math.abs(det) < 1e-12) return null;   // parallel to the triangle
  const inv = 1 / det;
  const t0 = origin.clone().sub(a);
  const u = t0.dot(p) * inv;
  if (u < -1e-9 || u > 1 + 1e-9) return null;
  const q = t0.cross(e1);
  const v = dir.dot(q) * inv;
  if (v < -1e-9 || u + v > 1 + 1e-9) return null;
  const t = e2.dot(q) * inv;
  return t >= 0 ? t : null;
}

/** Roots of at² + bt + c, in order, ignoring the imaginary ones. */
function quadratic(a: number, b: number, c: number): number[] {
  if (Math.abs(a) < 1e-15) return Math.abs(b) < 1e-15 ? [] : [-c / b];
  const disc = b * b - 4 * a * c;
  if (disc < 0) return [];
  const root = Math.sqrt(disc);
  return [(-b - root) / (2 * a), (-b + root) / (2 * a)];
}

/** Y-up (three.js) vertices as the Z-up frame pos and size are given in: (x, y, z) to (x, -z, y). */
function yupToZup(v: number[] | undefined): number[] | undefined {
  if (!v) return undefined;
  const out = new Array<number>(v.length);
  for (let i = 0; i < v.length; i += 3) {
    out[i] = v[i];
    out[i + 1] = -v[i + 2];
    out[i + 2] = v[i + 1];
  }
  return out;
}

/**
 * Every point a ray enters or leaves one geom, with the surface normal there.
 *
 * Analytic rather than tessellated: a sphere approximated by triangles would
 * report a depth and a normal that depend on how finely it happened to be
 * divided, and the error would be worst exactly where a hole usually goes — the
 * top of a dome. Meshes are the one case with no closed form, and there the
 * triangles ARE the surface, so intersecting them is exact.
 */
export function geomRayHits(geom: SceneGeom, origin: THREE.Vector3, dir: THREE.Vector3): SurfaceHit[] {
  const s = geom.size || [];
  const hits: SurfaceHit[] = [];

  if (geom.type === 'mesh') {
    // A static mesh keeps only its Y-up `vertices`; renderVertices is the
    // Z-up copy a dynamic one is drawn from. Read without the fallback, every
    // ray missed a static mesh -- the California relief took no pattern, and
    // no cut, anywhere on it.
    const verts = geom.renderVertices ?? yupToZup(geom.vertices);
    if (!verts || !geom.faces) return hits;
    const off = geom.pos || [0, 0, 0];
    const at = (i: number) => new THREE.Vector3(
      verts[i * 3] + (off[0] || 0), verts[i * 3 + 1] + (off[1] || 0), verts[i * 3 + 2] + (off[2] || 0),
    );
    for (let f = 0; f < geom.faces.length; f += 3) {
      const a = at(geom.faces[f]);
      const b = at(geom.faces[f + 1]);
      const c = at(geom.faces[f + 2]);
      const t = rayTriangle(origin, dir, a, b, c);
      if (t === null) continue;
      // Wound counter-clockwise seen from outside, so this points out.
      const n = b.clone().sub(a).cross(c.clone().sub(a));
      if (n.lengthSq() < 1e-24) continue;
      hits.push({ t, normal: n.normalize().toArray() });
    }
    return hits;
  }

  // Everything else is solved in the geom's own frame, where it is centred and
  // axis-aligned. The frame is rigid, so a ray parameter means the same thing
  // in both — no rescaling on the way back out — and a normal only needs
  // turning, not moving.
  let matrix = geomMatrix(geom);
  let halfLen = s[1] ?? s[0] ?? 0.1;
  if ((geom.type === 'cylinder' || geom.type === 'capsule') && geom.fromto && geom.fromto.length >= 6) {
    const f = fromtoFrame(geom.fromto);
    matrix = f.matrix;
    halfLen = f.halfLen;
  }
  const inverse = matrix.clone().invert();
  const o = origin.clone().applyMatrix4(inverse);
  const d = dir.clone().transformDirection(inverse);

  const rotation = new THREE.Matrix3().setFromMatrix4(matrix);
  const local: { t: number; normal: THREE.Vector3 }[] = [];
  const at = (t: number) => new THREE.Vector3(o.x + t * d.x, o.y + t * d.y, o.z + t * d.z);
  const withinZ = (t: number, h: number) => Math.abs(o.z + t * d.z) <= h + 1e-9;

  switch (geom.type) {
    case 'box': {
      // Slabs. A ray parallel to a slab either misses it or is inside it for
      // the whole of its length, which is what the degenerate branch says.
      const half = [s[0] ?? 0.1, s[1] ?? s[0] ?? 0.1, s[2] ?? s[0] ?? 0.1];
      const oa = [o.x, o.y, o.z];
      const da = [d.x, d.y, d.z];
      let near = -Infinity;
      let far = Infinity;
      let nearAxis = 0;
      let farAxis = 0;
      for (let a = 0; a < 3; a++) {
        if (Math.abs(da[a]) < 1e-12) {
          if (Math.abs(oa[a]) > half[a]) return hits;
          continue;
        }
        const t1 = (-half[a] - oa[a]) / da[a];
        const t2 = (half[a] - oa[a]) / da[a];
        if (Math.min(t1, t2) > near) { near = Math.min(t1, t2); nearAxis = a; }
        if (Math.max(t1, t2) < far) { far = Math.max(t1, t2); farAxis = a; }
      }
      if (near > far) break;
      // The face a slab boundary belongs to is the one the ray is heading away
      // from on entry, and towards on exit.
      const faceNormal = (axis: number, sign: number) => {
        const n = new THREE.Vector3();
        n.setComponent(axis, sign);
        return n;
      };
      local.push({ t: near, normal: faceNormal(nearAxis, -Math.sign(da[nearAxis] || 1)) });
      local.push({ t: far, normal: faceNormal(farAxis, Math.sign(da[farAxis] || 1)) });
      break;
    }
    case 'sphere': {
      const r = s[0] ?? 0.1;
      for (const t of quadratic(d.lengthSq(), 2 * o.dot(d), o.lengthSq() - r * r)) {
        local.push({ t, normal: at(t).normalize() });
      }
      break;
    }
    case 'ellipsoid': {
      // Squashed onto the unit sphere. Scaling origin and direction by the same
      // factors leaves the ray parameter alone, so the roots need no undoing —
      // but the normal does, and it is the gradient rather than the point.
      const r = [s[0] ?? 0.1, s[1] ?? s[0] ?? 0.1, s[2] ?? s[0] ?? 0.1];
      const oe = new THREE.Vector3(o.x / r[0], o.y / r[1], o.z / r[2]);
      const de = new THREE.Vector3(d.x / r[0], d.y / r[1], d.z / r[2]);
      for (const t of quadratic(de.lengthSq(), 2 * oe.dot(de), oe.lengthSq() - 1)) {
        const p = at(t);
        local.push({
          t,
          normal: new THREE.Vector3(p.x / (r[0] * r[0]), p.y / (r[1] * r[1]), p.z / (r[2] * r[2])).normalize(),
        });
      }
      break;
    }
    case 'cylinder':
    case 'capsule': {
      const r = s[0] ?? (geom.type === 'capsule' ? 0.05 : 0.1);
      for (const t of quadratic(
        d.x * d.x + d.y * d.y,
        2 * (o.x * d.x + o.y * d.y),
        o.x * o.x + o.y * o.y - r * r,
      )) {
        if (!withinZ(t, halfLen)) continue;
        const p = at(t);
        local.push({ t, normal: new THREE.Vector3(p.x, p.y, 0).normalize() });
      }
      if (geom.type === 'cylinder') {
        // The flat ends, which is how a ray straight down the axis hits at all.
        for (const end of [-halfLen, halfLen]) {
          if (Math.abs(d.z) < 1e-12) continue;
          const t = (end - o.z) / d.z;
          const p = at(t);
          if (p.x * p.x + p.y * p.y <= r * r + 1e-12) {
            local.push({ t, normal: new THREE.Vector3(0, 0, Math.sign(end) || 1) });
          }
        }
      } else {
        // The rounded ends are whole spheres; only the half beyond the barrel
        // is really surface, which is what the z test keeps.
        for (const end of [-halfLen, halfLen]) {
          const centre = new THREE.Vector3(0, 0, end);
          const oc = o.clone().sub(centre);
          for (const t of quadratic(d.lengthSq(), 2 * oc.dot(d), oc.lengthSq() - r * r)) {
            const p = at(t);
            if ((end > 0 && p.z >= end - 1e-9) || (end < 0 && p.z <= end + 1e-9)) {
              local.push({ t, normal: p.clone().sub(centre).normalize() });
            }
          }
        }
      }
      break;
    }
    default:
      break; // a plane has no inside to enter
  }

  for (const hit of local) {
    if (hit.t < 0) continue;
    hits.push({ t: hit.t, normal: hit.normal.applyMatrix3(rotation).normalize().toArray() });
  }
  return hits;
}

/**
 * Every surface of a body's positive shapes that a ray meets, nearest first.
 *
 * Coordinates are the body's own frame — the frame a geom's `pos` is written
 * in — so a caller has only to say where the ray starts and which way it goes.
 */
export function probeRay(node: SceneNode, origin: number[], direction: number[], exclude?: SceneGeom): SurfaceHit[] {
  const o = new THREE.Vector3(origin[0] ?? 0, origin[1] ?? 0, origin[2] ?? 0);
  const d = new THREE.Vector3(direction[0] ?? 0, direction[1] ?? 0, direction[2] ?? 0);
  if (d.lengthSq() < 1e-18) return [];
  d.normalize();
  const hits: SurfaceHit[] = [];
  for (const geom of csgSourceGeoms(node)) {
    if (!isPositive(geom) || geom === exclude) continue;
    hits.push(...geomRayHits(geom, o, d));
  }
  return hits.sort((a, b) => a.t - b.t);
}

/** How far outside a body a ray has to start to be certain it starts outside. */
function clearOf(node: SceneNode): number {
  const bounds = sourcePositiveBounds(node);
  if (!bounds) return 1;
  return Math.hypot(
    bounds.max[0] - bounds.min[0],
    bounds.max[1] - bounds.min[1],
    bounds.max[2] - bounds.min[2],
  ) + 1;
}

/**
 * The spot a ray from outside lands on: where it meets the part, and which way
 * the part faces there.
 *
 * This is what a click on a body, or a look down the camera, turns into. The
 * normal is forced to face the ray, because a mesh whose winding disagrees with
 * its neighbours — which the lattice editor draws in red precisely because it
 * happens — would otherwise hand back an inward normal and put the hole on the
 * wrong side of the surface.
 */
export function pickCutSpot(node: SceneNode, origin: number[], direction: number[], exclude?: SceneGeom): CutSpot | null {
  const hits = probeRay(node, origin, direction, exclude);
  if (hits.length === 0) return null;
  const d = new THREE.Vector3(direction[0] ?? 0, direction[1] ?? 0, direction[2] ?? 0).normalize();
  const first = hits[0];
  const at = [
    (origin[0] ?? 0) + d.x * first.t,
    (origin[1] ?? 0) + d.y * first.t,
    (origin[2] ?? 0) + d.z * first.t,
  ];
  const normal = new THREE.Vector3(first.normal[0], first.normal[1], first.normal[2]);
  if (normal.dot(d) > 0) normal.negate();
  return { at, normal: normal.toArray() };
}

/**
 * A flat face of a part: where its middle is, which way it faces, and its
 * outline — a box, a disk, or any other polygon — centred there.
 *
 * `half` is the box's two half-extents, or the disk's radius, in the frame a
 * cut at `at` along `normal` turned by `twist` is drawn in — so a cut given
 * these numbers covers the face exactly. A polygon has `outline` instead: its
 * corners, anticlockwise seen from outside, in that same frame.
 */
export interface FaceRegion {
  at: number[];
  normal: number[];
  shape: 'box' | 'cylinder' | 'polygon';
  half: number[];
  outline?: number[][];
  twist: number;
  /** The widest border an inset of this face can have before it closes up. */
  maxBorder: number;
  /**
   * Whether the face is on a closed solid. An open surface — a lone lattice
   * face, a sheet — has no inside, so nothing can be sunk into it; only a boss
   * can be stood on it.
   */
  closed: boolean;
  /** The geom the face belongs to — a boss's own top, say. */
  geom?: SceneGeom;
  /** Inner cavity rectangle [minX, maxX, minY, maxY] in mm in this face's frame, when the flat face is a rectangular rim. */
  holeRect?: [number, number, number, number];
}

/** Twice the signed area of a 2D loop: positive when it runs anticlockwise. */
function loopArea2(points: number[][]): number {
  let a = 0;
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    const q = points[(i + 1) % points.length];
    a += p[0] * q[1] - q[0] * p[1];
  }
  return a;
}

/** Whether two 2D segments cross, not counting a shared end. */
function segmentsCross(a: number[], b: number[], c: number[], d: number[]): boolean {
  const orient = (p: number[], q: number[], r: number[]) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
  const d1 = orient(c, d, a);
  const d2 = orient(c, d, b);
  const d3 = orient(a, b, c);
  const d4 = orient(a, b, d);
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
}

/**
 * A polygon moved in on every side by the same distance: the inset of a face.
 *
 * Each corner slides along the bisector of its two edges, by as much as keeps
 * both edges `border` in from where they were. Null once that is no longer a
 * polygon — an edge has shrunk past nothing and turned round, or two edges
 * have crossed — which is where an inset has closed up.
 */
export function insetPolygon(points: number[][], border: number): number[][] | null {
  const n = points.length;
  if (n < 3) return null;
  if (border <= 0) return points.map((p) => [...p]);
  const out: number[][] = [];
  for (let i = 0; i < n; i++) {
    const p0 = points[(i + n - 1) % n];
    const p1 = points[i];
    const p2 = points[(i + 1) % n];
    const e1 = [p1[0] - p0[0], p1[1] - p0[1]];
    const e2 = [p2[0] - p1[0], p2[1] - p1[1]];
    const l1 = Math.hypot(e1[0], e1[1]);
    const l2 = Math.hypot(e2[0], e2[1]);
    if (l1 < 1e-12 || l2 < 1e-12) return null;
    // Inward is to the LEFT of an anticlockwise loop.
    const n1 = [-e1[1] / l1, e1[0] / l1];
    const n2 = [-e2[1] / l2, e2[0] / l2];
    const denom = 1 + n1[0] * n2[0] + n1[1] * n2[1];
    if (denom < 1e-6) return null;
    out.push([p1[0] + border * (n1[0] + n2[0]) / denom, p1[1] + border * (n1[1] + n2[1]) / denom]);
  }
  for (let i = 0; i < n; i++) {
    const a = points[i], b = points[(i + 1) % n];
    const c = out[i], d = out[(i + 1) % n];
    if ((b[0] - a[0]) * (d[0] - c[0]) + (b[1] - a[1]) * (d[1] - c[1]) <= 0) return null;
  }
  if (loopArea2(out) <= 0) return null;
  for (let i = 0; i < n; i++) {
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      if (segmentsCross(out[i], out[(i + 1) % n], out[j], out[(j + 1) % n])) return null;
    }
  }
  return out;
}

/** The widest border insetPolygon will take, found by halving. */
function maxPolygonBorder(points: number[][]): number {
  let lo = 0;
  let hi = Math.sqrt(Math.abs(loopArea2(points)) / 2);
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    if (insetPolygon(points, mid)) lo = mid; else hi = mid;
  }
  return lo;
}

/**
 * A prism: a 2D outline (anticlockwise) stood from z = `z0` to `z1`, wound
 * outward. Flat arrays, the way a mesh geom holds them. Shared by a polygon
 * cut and by the ghost that previews one.
 */
export function prismMesh(outline: number[][], z0: number, z1: number, holes: number[][][] = []): { positions: number[]; faces: number[] } {
  // Every loop's points in one list — the outline, then each hole — bottom
  // ring first and top ring after it, so a point's top is `total` further on.
  const loops = [outline, ...holes];
  const all = loops.flat();
  const total = all.length;
  const positions: number[] = [];
  for (const [x, y] of all) positions.push(x, y, z0);
  for (const [x, y] of all) positions.push(x, y, z1);
  const faces: number[] = [];
  const caps = THREE.ShapeUtils.triangulateShape(
    outline.map(([x, y]) => new THREE.Vector2(x, y)),
    holes.map((h) => h.map(([x, y]) => new THREE.Vector2(x, y))),
  );
  for (const [a, b, c] of caps) {
    // Whatever order the triangulator hands back, the top faces up and the
    // bottom down.
    const up = loopArea2([all[a], all[b], all[c]]) > 0;
    const [p, q, r] = up ? [a, b, c] : [a, c, b];
    faces.push(total + p, total + q, total + r);
    faces.push(r, q, p);
  }
  // Walls face out of the solid: away from the middle of the outline, and
  // into each hole. Which way a loop runs decides which order does that.
  let start = 0;
  loops.forEach((loop, k) => {
    const n = loop.length;
    const outward = (loopArea2(loop) > 0) === (k === 0);
    for (let i = 0; i < n; i++) {
      const a = start + i;
      const b = start + ((i + 1) % n);
      if (outward) faces.push(a, b, total + b, a, total + b, total + a);
      else faces.push(b, a, total + a, b, total + a, total + b);
    }
    start += n;
  });
  return { positions, faces };
}

/** A disk or a box outline as a polygon, for a ghost that draws every shape one way. */
export function regionOutline(region: FaceRegion, border: number): number[][] | null {
  if (region.shape === 'polygon') return region.outline ? insetPolygon(region.outline, border) : null;
  if (region.shape === 'box') {
    const [hx, hy] = [region.half[0] - border, region.half[1] - border];
    if (hx <= 0 || hy <= 0) return null;
    return [[-hx, -hy], [hx, -hy], [hx, hy], [-hx, hy]];
  }
  const r = region.half[0] - border;
  if (r <= 0) return null;
  return Array.from({ length: 48 }, (_, i) => [r * Math.cos((i / 48) * 2 * Math.PI), r * Math.sin((i / 48) * 2 * Math.PI)]);
}

/** The twist that turns a cut's frame along `normal` so its X runs along `u`. */
function twistOnto(normal: THREE.Vector3, u: THREE.Vector3): number {
  const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, 1), normal);
  const x = new THREE.Vector3(1, 0, 0).applyQuaternion(q);
  const y = new THREE.Vector3(0, 1, 0).applyQuaternion(q);
  return Math.atan2(u.dot(y), u.dot(x));
}

/**
 * The flat mesh region a triangle belongs to, as a rectangle or a disk.
 *
 * Grown from the triangle across shared edges while the neighbours lie in the
 * same plane, which is what a face is on a mesh: a lattice quad, the top of an
 * extrusion, the cap of an imported cylinder. Then fitted: a rectangle when the
 * region fills its tightest bounding rectangle, a disk when it fills its
 * circle, and nothing otherwise — an L-shaped face has no inset that a box or a
 * disk can draw without spilling onto the faces around it.
 */
function meshFaceRegion(geom: SceneGeom, hitFace: number): FaceRegion | null {
  const verts = (geom.renderVertices ?? yupToZup(geom.vertices))!;
  const faces = geom.faces!;
  const off = geom.pos || [0, 0, 0];
  const at = (i: number) => new THREE.Vector3(
    verts[i * 3] + (off[0] || 0), verts[i * 3 + 1] + (off[1] || 0), verts[i * 3 + 2] + (off[2] || 0),
  );
  const normalOf = (f: number) => {
    const a = at(faces[f]);
    return at(faces[f + 1]).sub(a).cross(at(faces[f + 2]).sub(a));
  };
  const n0 = normalOf(hitFace);
  if (n0.lengthSq() < 1e-24) return null;
  n0.normalize();
  const p0 = at(faces[hitFace]);

  // Size of the whole mesh, for a tolerance that means the same at any scale.
  let extent = 0;
  for (let i = 0; i < verts.length; i++) extent = Math.max(extent, Math.abs(verts[i]));
  const eps = Math.max(1e-9, extent * 1e-5);

  const byEdge = new Map<string, number[]>();
  const edgeKey = (a: number, b: number) => (a < b ? `${a},${b}` : `${b},${a}`);
  for (let f = 0; f < faces.length; f += 3) {
    for (let k = 0; k < 3; k++) {
      const key = edgeKey(faces[f + k], faces[f + (k + 1) % 3]);
      const list = byEdge.get(key);
      if (list) list.push(f); else byEdge.set(key, [f]);
    }
  }
  const coplanar = (f: number) => {
    const n = normalOf(f);
    if (n.lengthSq() < 1e-24) return false;
    if (n.normalize().dot(n0) < 0.9999) return false;
    for (let k = 0; k < 3; k++) if (Math.abs(at(faces[f + k]).sub(p0).dot(n0)) > eps) return false;
    return true;
  };
  const region = new Set<number>([hitFace]);
  const queue = [hitFace];
  while (queue.length > 0) {
    const f = queue.pop()!;
    for (let k = 0; k < 3; k++) {
      for (const g of byEdge.get(edgeKey(faces[f + k], faces[f + (k + 1) % 3])) ?? []) {
        if (region.has(g) || !coplanar(g)) continue;
        region.add(g);
        queue.push(g);
      }
    }
  }

  // The region's outline: edges only one of its triangles uses.
  const count = new Map<string, number>();
  for (const f of region) {
    for (let k = 0; k < 3; k++) {
      const key = edgeKey(faces[f + k], faces[f + (k + 1) % 3]);
      count.set(key, (count.get(key) ?? 0) + 1);
    }
  }
  const outline: [THREE.Vector3, THREE.Vector3][] = [];
  const outlineIdx: [number, number][] = [];
  for (const [key, c] of count) {
    if (c !== 1) continue;
    const [a, b] = key.split(',').map(Number);
    outline.push([at(a), at(b)]);
    outlineIdx.push([a, b]);
  }
  if (outline.length < 3) return null;
  let area = 0;
  for (const f of region) area += normalOf(f).length() / 2;
  if (area < 1e-18) return null;

  // Tightest rectangle: its sides run along one of the outline's own edges.
  const points = outline.flatMap(([a, b]) => [a, b]);
  let best: { u: THREE.Vector3; v: THREE.Vector3; min: number[]; max: number[]; area: number } | null = null;
  for (const [a, b] of outline) {
    const u = b.clone().sub(a);
    u.sub(n0.clone().multiplyScalar(u.dot(n0)));
    if (u.lengthSq() < 1e-24) continue;
    u.normalize();
    const v = n0.clone().cross(u);
    const min = [Infinity, Infinity];
    const max = [-Infinity, -Infinity];
    for (const p of points) {
      const c = [p.dot(u), p.dot(v)];
      for (let k = 0; k < 2; k++) {
        if (c[k] < min[k]) min[k] = c[k];
        if (c[k] > max[k]) max[k] = c[k];
      }
    }
    const boxArea = (max[0] - min[0]) * (max[1] - min[1]);
    if (!best || boxArea < best.area) best = { u, v, min, max, area: boxArea };
  }
  if (!best) return null;
  const plane = p0.dot(n0);

  const integrity = analyzeMesh(verts, faces);
  const closed = !!integrity?.closed;

  if (area / best.area > 0.98) {
    const cu = (best.min[0] + best.max[0]) / 2;
    const cv = (best.min[1] + best.max[1]) / 2;
    const centre = best.u.clone().multiplyScalar(cu).addScaledVector(best.v, cv).addScaledVector(n0, plane);
    const half = [(best.max[0] - best.min[0]) / 2, (best.max[1] - best.min[1]) / 2];
    return {
      at: centre.toArray(),
      normal: n0.toArray(),
      shape: 'box',
      half,
      twist: twistOnto(n0, best.u),
      maxBorder: Math.min(half[0], half[1]),
      closed,
    };
  }

  // Rectangular rim (e.g. top rim of an already-hollowed OpenSCAD box):
  // outline splits into an outer rectangular loop and an inner cavity loop.
  {
    const adj = new Map<number, number[]>();
    for (const [a, b] of outlineIdx) {
      let la = adj.get(a); if (!la) { la = []; adj.set(a, la); } la.push(b);
      let lb = adj.get(b); if (!lb) { lb = []; adj.set(b, lb); } lb.push(a);
    }
    const visited = new Set<number>();
    const loops: { minU: number; maxU: number; minV: number; maxV: number; polyArea: number }[] = [];
    for (const start of adj.keys()) {
      if (visited.has(start)) continue;
      const ring: number[] = [];
      let cur = start;
      let prev = -1;
      while (true) {
        visited.add(cur);
        ring.push(cur);
        const nexts = (adj.get(cur) ?? []).filter((n) => n !== prev);
        const next = nexts.find((n) => !visited.has(n));
        if (next === undefined) break;
        prev = cur;
        cur = next;
      }
      if (ring.length < 3) continue;
      let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity, area2 = 0;
      const pts2: [number, number][] = ring.map((idx) => {
        const p = at(idx);
        const u = p.dot(best!.u);
        const v = p.dot(best!.v);
        if (u < minU) minU = u; if (u > maxU) maxU = u;
        if (v < minV) minV = v; if (v > maxV) maxV = v;
        return [u, v];
      });
      for (let i = 0; i < pts2.length; i++) {
        const [x0, y0] = pts2[i];
        const [x1, y1] = pts2[(i + 1) % pts2.length];
        area2 += x0 * y1 - x1 * y0;
      }
      loops.push({ minU, maxU, minV, maxV, polyArea: Math.abs(area2) / 2 });
    }
    if (loops.length >= 2) {
      loops.sort((a, b) => b.polyArea - a.polyArea);
      const outerLoop = loops[0];
      const innerLoop = loops[1];
      const outerBoxArea = (outerLoop.maxU - outerLoop.minU) * (outerLoop.maxV - outerLoop.minV);
      const innerBoxArea = (innerLoop.maxU - innerLoop.minU) * (innerLoop.maxV - innerLoop.minV);
      const strictlyInside =
        innerLoop.minU > best.min[0] + eps &&
        innerLoop.maxU < best.max[0] - eps &&
        innerLoop.minV > best.min[1] + eps &&
        innerLoop.maxV < best.max[1] - eps;
      if (
        outerBoxArea > 1e-18 &&
        outerLoop.polyArea / outerBoxArea > 0.90 &&
        innerBoxArea > 1e-18 &&
        innerLoop.polyArea / innerBoxArea > 0.85 &&
        strictlyInside
      ) {
        const cu = (best.min[0] + best.max[0]) / 2;
        const cv = (best.min[1] + best.max[1]) / 2;
        const centre = best.u.clone().multiplyScalar(cu).addScaledVector(best.v, cv).addScaledVector(n0, plane);
        const half = [(best.max[0] - best.min[0]) / 2, (best.max[1] - best.min[1]) / 2];
        const holeRect: [number, number, number, number] = [
          (innerLoop.minU - cu) * 1000,
          (innerLoop.maxU - cu) * 1000,
          (innerLoop.minV - cv) * 1000,
          (innerLoop.maxV - cv) * 1000,
        ];
        return {
          at: centre.toArray(),
          normal: n0.toArray(),
          shape: 'box',
          half,
          twist: twistOnto(n0, best.u),
          maxBorder: Math.min(half[0], half[1]),
          closed,
          holeRect,
        };
      }
    }
  }

  // A disk: the circle through the outline's middle, inscribed so that it
  // stays on the face between the corners of a faceted circle.
  const centre = new THREE.Vector3();
  for (const p of points) centre.add(p);
  centre.multiplyScalar(1 / points.length);
  let inner = Infinity;
  for (const [a, b] of outline) inner = Math.min(inner, a.clone().add(b).multiplyScalar(0.5).distanceTo(centre));
  // A faceted circle, not merely a round-ish polygon: an octagon fills its
  // inscribed circle to within 6%, and would be drawn as a disk if this asked
  // only about area. Twelve sides fill it to within 2.3%.
  const fill = area / (Math.PI * inner * inner);
  if (Number.isFinite(inner) && inner > 0 && outline.length >= 12 && fill > 0.97 && fill < 1.03) {
    return { at: centre.toArray(), normal: n0.toArray(), shape: 'cylinder', half: [inner], twist: 0, maxBorder: inner, closed };
  }

  /*
   * Any other flat face is its own outline: the boundary edges chained into one
   * loop. Triangles are wound anticlockwise seen from outside, so their edges
   * along the boundary already run anticlockwise round it. More than one loop
   * is a face with a hole in it, which a single prism cannot follow.
   */
  const next = new Map<number, number>();
  for (const f of region) {
    for (let k = 0; k < 3; k++) {
      const a = faces[f + k];
      const b = faces[f + (k + 1) % 3];
      if (count.get(edgeKey(a, b)) === 1) next.set(a, b);
    }
  }
  const start = next.keys().next().value as number | undefined;
  if (start === undefined) return null;
  const loop: number[] = [];
  for (let v: number | undefined = start; v !== undefined && loop.length <= next.size; v = next.get(v)) {
    loop.push(v);
    if (next.get(v) === start) break;
  }
  if (loop.length !== next.size || next.get(loop[loop.length - 1]) !== start) return null;

  const turn = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, 1), n0);
  const ax = new THREE.Vector3(1, 0, 0).applyQuaternion(turn);
  const ay = new THREE.Vector3(0, 1, 0).applyQuaternion(turn);
  let flat = loop.map((i) => { const p = at(i); return [p.dot(ax), p.dot(ay)]; });
  // Corners in the middle of a straight edge are where triangles met, not
  // corners of the face, and would put a kink in the inset.
  flat = flat.filter((p, i) => {
    const a = flat[(i + flat.length - 1) % flat.length];
    const b = flat[(i + 1) % flat.length];
    const cross = (p[0] - a[0]) * (b[1] - p[1]) - (p[1] - a[1]) * (b[0] - p[0]);
    return Math.abs(cross) > eps * Math.hypot(b[0] - a[0], b[1] - a[1]);
  });
  if (flat.length < 3 || loopArea2(flat) <= 0) return null;

  // Centred on its area centroid, which is where a cut's line goes through.
  let cx = 0, cy = 0, a2 = 0;
  for (let i = 0; i < flat.length; i++) {
    const p = flat[i];
    const q = flat[(i + 1) % flat.length];
    const c = p[0] * q[1] - q[0] * p[1];
    a2 += c;
    cx += (p[0] + q[0]) * c;
    cy += (p[1] + q[1]) * c;
  }
  cx /= 3 * a2;
  cy /= 3 * a2;
  const polygon = flat.map(([x, y]) => [x - cx, y - cy]);
  const middle = ax.clone().multiplyScalar(cx).addScaledVector(ay, cy).addScaledVector(n0, plane);
  return {
    at: middle.toArray(),
    normal: n0.toArray(),
    shape: 'polygon',
    half: [],
    outline: polygon,
    twist: 0,
    maxBorder: maxPolygonBorder(polygon),
    closed,
  };
}

/**
 * The flat face a ray from outside lands on, or null if what it lands on is
 * not flat: the side of a cylinder, a sphere, an irregular mesh face.
 *
 * A box's six faces, a cylinder's two ends, and the flat regions of a mesh are
 * faces. `exclude` leaves one geom out, so a boss can be asked about the face
 * it stands on rather than about its own top.
 */
export function flatFaceAt(
  node: SceneNode,
  origin: number[],
  direction: number[],
  exclude?: SceneGeom,
): FaceRegion | null {
  const o = new THREE.Vector3(origin[0] ?? 0, origin[1] ?? 0, origin[2] ?? 0);
  const d = new THREE.Vector3(direction[0] ?? 0, direction[1] ?? 0, direction[2] ?? 0);
  if (d.lengthSq() < 1e-18) return null;
  d.normalize();

  // The nearest hit, and whose it is.
  let nearest: { t: number; geom: SceneGeom; normal: number[]; face?: number } | null = null;
  for (const geom of csgSourceGeoms(node)) {
    if (!isPositive(geom) || geom === exclude) continue;
    if (geom.type === 'mesh') {
      const verts = geom.renderVertices ?? yupToZup(geom.vertices);
      if (!verts || !geom.faces) continue;
      const off = geom.pos || [0, 0, 0];
      const at = (i: number) => new THREE.Vector3(
        verts[i * 3] + (off[0] || 0), verts[i * 3 + 1] + (off[1] || 0), verts[i * 3 + 2] + (off[2] || 0),
      );
      for (let f = 0; f < geom.faces.length; f += 3) {
        const a = at(geom.faces[f]);
        const b = at(geom.faces[f + 1]);
        const c = at(geom.faces[f + 2]);
        const t = rayTriangle(o, d, a, b, c);
        if (t === null || (nearest && t >= nearest.t)) continue;
        const n = b.clone().sub(a).cross(c.clone().sub(a));
        if (n.lengthSq() < 1e-24) continue;
        nearest = { t, geom, normal: n.normalize().toArray(), face: f };
      }
      continue;
    }
    for (const hit of geomRayHits(geom, o, d)) {
      if (!nearest || hit.t < nearest.t) nearest = { t: hit.t, geom, normal: hit.normal };
    }
  }
  if (!nearest) return null;
  const region = faceRegionOf(nearest.geom, nearest.normal, nearest.face);
  return region ? { ...region, geom: nearest.geom } : null;
}

/**
 * The face a face feature was made on, found again: from well outside along
 * its own line, with the feature itself left out — a boss would otherwise be
 * found standing on its own top. Null when the face is no longer flat or no
 * longer there.
 */
export function faceUnderFeature(node: SceneNode, feature: SceneGeom): FaceRegion | null {
  const n = feature.cutNormal ?? [0, 0, 1];
  const at = feature.cutAt ?? [0, 0, 0];
  const away = clearOf(node);
  return flatFaceAt(node, at.map((v, a) => v + (n[a] ?? 0) * away), n.map((v) => -v), feature);
}

/** The flat face of one geom that a hit with this normal (or on this triangle) is on. */
function faceRegionOf(geom: SceneGeom, hitNormal: number[], hitFace?: number): FaceRegion | null {
  if (geom.type === 'mesh') return hitFace === undefined ? null : meshFaceRegion(geom, hitFace);

  // Primitives are read in their own frame, where their faces are axis-aligned.
  const s = geom.size || [];
  let matrix = geomMatrix(geom);
  let halfLen = s[1] ?? s[0] ?? 0.1;
  if ((geom.type === 'cylinder') && geom.fromto && geom.fromto.length >= 6) {
    const f = fromtoFrame(geom.fromto);
    matrix = f.matrix;
    halfLen = f.halfLen;
  }
  const rotation = new THREE.Matrix3().setFromMatrix4(matrix);
  const toLocal = rotation.clone().transpose();
  const local = new THREE.Vector3(...(hitNormal as [number, number, number])).applyMatrix3(toLocal);
  const toBody = (p: THREE.Vector3) => p.clone().applyMatrix4(matrix);
  const turn = (v: THREE.Vector3) => v.clone().applyMatrix3(rotation).normalize();

  if (geom.type === 'box') {
    const half = [s[0] ?? 0.1, s[1] ?? s[0] ?? 0.1, s[2] ?? s[0] ?? 0.1];
    const c = [Math.abs(local.x), Math.abs(local.y), Math.abs(local.z)];
    const a = c[0] >= c[1] && c[0] >= c[2] ? 0 : c[1] >= c[2] ? 1 : 2;
    const sign = local.getComponent(a) < 0 ? -1 : 1;
    const [ua, va] = [0, 1, 2].filter((k) => k !== a);
    const centre = new THREE.Vector3().setComponent(a, sign * half[a]);
    const normal = turn(new THREE.Vector3().setComponent(a, sign));
    const u = turn(new THREE.Vector3().setComponent(ua, 1));
    return {
      at: toBody(centre).toArray(),
      normal: normal.toArray(),
      shape: 'box',
      half: [half[ua], half[va]],
      twist: twistOnto(normal, u),
      maxBorder: Math.min(half[ua], half[va]),
      closed: true,
    };
  }
  if (geom.type === 'cylinder' && Math.abs(local.z) > 0.999) {
    const sign = local.z < 0 ? -1 : 1;
    return {
      at: toBody(new THREE.Vector3(0, 0, sign * halfLen)).toArray(),
      normal: turn(new THREE.Vector3(0, 0, sign)).toArray(),
      shape: 'cylinder',
      half: [s[0] ?? 0.1],
      twist: 0,
      maxBorder: s[0] ?? 0.1,
      closed: true,
    };
  }
  return null;
}

/**
 * Where a cut's own line meets the part, and how much material is under it.
 *
 * The ray is the cut's line: it starts well outside along the stored normal and
 * travels back down it, so a hole re-measures itself against whatever is under
 * it now. What it measures is the one wall the cut is on: the stretch of
 * material the stored point is in, or the next one along the line when the
 * face has moved away from it. A hole "through" the side of a hollow box goes
 * through that side, not the far one too; a second hole is a second cut. It
 * also finds an inside face's own wall, where the first surface from outside
 * is the opposite wall.
 *
 * Returns null when the line misses the part altogether — a hole hanging off
 * the edge — and the caller keeps whatever the cut had.
 */
export function surfaceUnder(
  node: SceneNode,
  at: number[],
  normal: number[],
  /**
   * A boss is itself positive material, so a ray down its line would meet its
   * own top first — and a boss re-measured from its own top grows by its
   * height every time it is reconciled. It is left out of its own probe.
   */
  exclude?: SceneGeom,
): { entry: number[]; thickness: number } | null {
  const n = new THREE.Vector3(normal[0] ?? 0, normal[1] ?? 0, normal[2] ?? 1);
  if (n.lengthSq() < 1e-18) return null;
  n.normalize();
  const away = clearOf(node);
  const origin = [
    (at[0] ?? 0) + n.x * away,
    (at[1] ?? 0) + n.y * away,
    (at[2] ?? 0) + n.z * away,
  ];
  const back = [-n.x, -n.y, -n.z];
  const hits = probeRay(node, origin, back, exclude);
  if (hits.length === 0) return null;
  const outline: [number, number] = [hits[0].t, hits[hits.length - 1].t];
  const spans = materialSpans(node, origin, back, exclude);
  const eps = 1e-6;
  let wall = outline;
  // The line starts outside the part, so a stretch starting at 0 is an open
  // mesh with an odd count of crossings, no telling inside from out: those
  // keep the outline, first surface to last.
  if (spans.length && spans[0][0] > 1e-9) {
    const holding = spans.find(([a, b]) => a - eps <= away && away <= b + eps);
    // A point in no wall but on the outline is a ring or a groove centred on
    // a hole (an O-ring round a jar's rim): it was put on that outer face and
    // measures from it.
    const onOutline = hits.some((h) => Math.abs(h.t - away) < eps);
    if (holding) wall = holding;
    else if (!onOutline) wall = spans.find(([a]) => a > away) ?? spans[spans.length - 1];
  }
  const [first, last] = wall;
  return {
    entry: [origin[0] - n.x * first, origin[1] - n.y * first, origin[2] - n.z * first],
    thickness: Math.max(0, last - first),
  };
}

/**
 * Where a line from a point inside the part, going along `n`, comes out of it:
 * the nearest surface that way. Null when nothing is in that direction, and
 * the cut then sits on its point.
 */
function exitFrom(
  node: SceneNode, at: number[], n: THREE.Vector3, exclude: SceneGeom,
): { exit: number[]; distance: number } | null {
  const hits = probeRay(node, at, n.toArray(), exclude).filter((h) => h.t > 1e-9);
  if (hits.length === 0) return null;
  const t = Math.min(...hits.map((h) => h.t));
  return { exit: [at[0] + n.x * t, at[1] + n.y * t, at[2] + n.z * t], distance: t };
}

/** Entry/exit pairs of one geom along a ray, starting inside when the hits are odd. */
function spansOf(geom: SceneGeom, o: THREE.Vector3, d: THREE.Vector3): [number, number][] {
  const raw = geomRayHits(geom, o, d).map((h) => h.t).sort((a, b) => a - b);
  // Deduplicate near-coincident hits when a ray lands on a shared triangle edge
  // or cylinder cap fan-centre vertex of an OpenSCAD/CSG mesh; otherwise an odd
  // duplicate count flips parity and drops the real span.
  const ts: number[] = [];
  for (const t of raw) {
    if (ts.length === 0 || t - ts[ts.length - 1] > 1e-7) ts.push(t);
  }
  if (ts.length % 2) ts.unshift(0);
  const out: [number, number][] = [];
  for (let i = 0; i + 1 < ts.length; i += 2) if (ts[i + 1] > ts[i]) out.push([ts[i], ts[i + 1]]);
  return out;
}

function unionSpans(spans: [number, number][]): [number, number][] {
  const sorted = [...spans].sort((a, b) => a[0] - b[0]);
  const out: [number, number][] = [];
  for (const [a, b] of sorted) {
    const last = out[out.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

/**
 * The stretches of real material along a ray: the positive shapes joined, the
 * negative ones taken out. probeRay sees only the positives, so to it a box
 * hollowed by a smaller box is solid right across, and a window "through" one
 * wall went through the far wall as well.
 */
export function materialSpans(node: SceneNode, origin: number[], direction: number[], exclude?: SceneGeom): [number, number][] {
  const o = new THREE.Vector3(origin[0] ?? 0, origin[1] ?? 0, origin[2] ?? 0);
  const d = new THREE.Vector3(direction[0] ?? 0, direction[1] ?? 0, direction[2] ?? 0);
  if (d.lengthSq() < 1e-18) return [];
  d.normalize();
  // Evaluate sequentially in authored order so a union added after a cavity
  // subtraction (e.g. an insert_boss or standoff standing on an enclosure floor)
  // is not eaten by the earlier cavity cutter.
  let out: [number, number][] = [];
  for (const g of csgSourceGeoms(node)) {
    if (g === exclude || g.role === 'visual' || g.hardware?.kind === 'snap_hook' || g.hardware?.kind === 'snap_catch') continue;
    if (isPositive(g)) {
      const added = spansOf(g, o, d);
      if (added.length) out = unionSpans([...out, ...added]);
    } else if (g.csg === 'difference' && !g.cutNormal && (g.type === 'mesh' || g.pos)) {
      // Not the face cuts (they carry a normal): a hole or a nut's pocket is a
      // feature in a wall, not where the wall is, and the pieces of one fastener
      // would otherwise shorten each other.
      for (const [a, b] of unionSpans(spansOf(g, o, d))) {
        out = out.flatMap(([x, y]): [number, number][] => {
          if (b <= x || a >= y) return [[x, y]];
          const keep: [number, number][] = [];
          if (a > x) keep.push([x, a]);
          if (b < y) keep.push([b, y]);
          return keep;
        });
      }
    }
  }
  return out.filter(([a, b]) => b - a > 1e-7);
}

/**
 * The wall a feature stands on or cuts through, from a spot on any face of
 * it, inside or out: just off the face, looking back in, the first stretch of
 * material met. Its start is the face, its length the wall's thickness.
 */
export function wallUnder(node: SceneNode, at: number[], normal: number[], exclude?: SceneGeom): { entry: number[]; thickness: number } | null {
  const n = new THREE.Vector3(normal[0] ?? 0, normal[1] ?? 0, normal[2] ?? 1);
  if (n.lengthSq() < 1e-18) return null;
  n.normalize();
  const lift = 0.001;
  const origin = [(at[0] ?? 0) + n.x * lift, (at[1] ?? 0) + n.y * lift, (at[2] ?? 0) + n.z * lift];
  const first = materialSpans(node, origin, [-n.x, -n.y, -n.z], exclude)[0];
  if (!first) return null;
  return { entry: [origin[0] - n.x * first[0], origin[1] - n.y * first[0], origin[2] - n.z * first[0]], thickness: first[1] - first[0] };
}

/**
 * `pos`, `size` and `quat` for a cut, from where it enters and how deep it goes.
 *
 * The cross-section comes from the geom's own `size`, so resizing a hole is an
 * ordinary size edit; the length, the place along the cut's line and the turn
 * onto it are what is worked out here.
 */
export function cutGeometry(
  node: SceneNode,
  geom: SceneGeom,
): Partial<SceneGeom> | null {
  const normal = geom.cutNormal ?? [0, 0, 1];
  const n = new THREE.Vector3(normal[0] ?? 0, normal[1] ?? 0, normal[2] ?? 1);
  if (n.lengthSq() < 1e-18) return null;
  n.normalize();

  /*
   * A face prism's vertices are baked into the body frame, so it has no pos of
   * its own. One that has one was left it by the lattice walk-back before that
   * moved anchors instead, and the offset is exactly how far its anchor should
   * have moved: folded back in, it lands on its face again.
   */
  if (geom.cutAxis && geom.cutAxis.length >= 6 && geom.type === 'cylinder') return axialCut(geom);

  const prism = geom.type === 'mesh' && !!geom.cutOutline;
  const drift = prism && geom.pos ? geom.pos : [0, 0, 0];
  const anchor = (geom.cutAt ?? [0, 0, 0]).map((v, a) => v + (drift[a] ?? 0));
  const inside = geom.cutInside ? exitFrom(node, anchor, n, geom) : null;
  const under = inside ? null : surfaceUnder(node, anchor, n.toArray(), geom);
  const entry = new THREE.Vector3(...(inside ? inside.exit : under ? under.entry : anchor));
  const s = geom.size || [];
  const over = cutOvershoot(node);

  // A shape's own +Z turned onto the cut's line. Every solid here is a body of
  // revolution about that axis or a box, so one rotation orients all of them —
  // then turned about that line by the twist, which only a box can tell.
  const quat = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, 1), n);
  if (geom.cutTwist) quat.multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), geom.cutTwist));
  const mjQuat = [quat.w, quat.x, quat.y, quat.z].map(v => +v.toFixed(9));

  if (geom.type === 'mesh' && geom.cutProfile && geom.cutProfile.length >= 3) {
    // A side profile stood up on the face and extruded across it, from the
    // wall it was put on (an inside face too). Points on the surface (z = 0)
    // are sunk into that wall so the boss overlaps it, but never out through
    // its far side.
    const wall = wallUnder(node, anchor, n.toArray(), geom);
    const base = new THREE.Vector3(...(wall ? wall.entry : entry.toArray()));
    const sink = wall ? Math.min(over, 0.9 * wall.thickness) : over;
    const width = Math.max(1e-6, geom.cutWidth || 0.005);
    const profile = geom.cutProfile.map(([x, z]) => [x, z <= 1e-9 ? z - sink : z]);
    // prismMesh extrudes (u, v) along its own Z; here u is the cut's X, v its
    // normal and the extrusion its Y. That swap is a mirror, so the faces are
    // turned back round to keep them facing out.
    const shape = prismMesh(profile, -width / 2, width / 2);
    const m = new THREE.Matrix4().makeRotationFromQuaternion(quat).setPosition(base);
    const p = new THREE.Vector3();
    const zup: number[] = [];
    for (let i = 0; i < shape.positions.length; i += 3) {
      p.set(shape.positions[i], shape.positions[i + 2], shape.positions[i + 1]).applyMatrix4(m);
      zup.push(+p.x.toFixed(7), +p.y.toFixed(7), +p.z.toFixed(7));
    }
    const faces: number[] = [];
    for (let i = 0; i < shape.faces.length; i += 3) faces.push(shape.faces[i], shape.faces[i + 2], shape.faces[i + 1]);
    return { renderVertices: zup, vertices: zupArrayToYup(zup), faces, dynamic: true };
  }

  if (geom.cutWall && geom.type === 'box') {
    // Through the one wall it is on, not the part: a catch window in a box's
    // side must not come out through the opposite side too.
    const wall = wallUnder(node, anchor, n.toArray(), geom);
    if (wall) {
      const extra = 0.0005;
      const length = wall.thickness + 2 * extra;
      const centre = new THREE.Vector3(...wall.entry).addScaledVector(n, -wall.thickness / 2);
      return { pos: centre.toArray().map(v => +v.toFixed(6)), size: [s[0] ?? 0.005, s[1] ?? 0.005, length / 2], quat: mjQuat };
    }
  }

  if (prism && geom.cutOutline) {
    // A face of any other shape: its outline stood up as a prism, over the
    // same length a box cut would have, baked into the body frame — the frame
    // every mesh geom's vertices are read in.
    const boss = geom.csg === 'union';
    const height = Math.max(1e-6, geom.cutDepth || 0);
    const through = !boss && !(geom.cutDepth && geom.cutDepth > 0);
    const reach = boss ? height : through ? (under?.thickness ?? 0) + over : geom.cutDepth!;
    const length = reach + over;
    const centre = entry.clone().addScaledVector(n, boss ? (height - over) / 2 : (over - reach) / 2);
    const shape = prismMesh(geom.cutOutline, -length / 2, length / 2, geom.cutHoles);
    const m = new THREE.Matrix4().makeRotationFromQuaternion(quat).setPosition(centre);
    const p = new THREE.Vector3();
    const zup: number[] = [];
    for (let i = 0; i < shape.positions.length; i += 3) {
      p.set(shape.positions[i], shape.positions[i + 1], shape.positions[i + 2]).applyMatrix4(m);
      zup.push(+p.x.toFixed(7), +p.y.toFixed(7), +p.z.toFixed(7));
    }
    const drifted = drift.some((v) => Math.abs(v) > 0);
    return {
      renderVertices: zup, vertices: zupArrayToYup(zup), faces: shape.faces, dynamic: true,
      ...(drifted ? { cutAt: entry.toArray().map(v => +v.toFixed(6)), pos: [0, 0, 0] } : {}),
    };
  }

  if (geom.csg === 'union') {
    // A boss: out of the surface by its height, and sunk into it by the
    // overshoot so the two solids overlap instead of touching — touching faces
    // are as undecidable to a union as to a difference.
    const height = Math.max(1e-6, geom.cutDepth || 0);
    const centre = entry.clone().addScaledVector(n, (height - over) / 2);
    const pos = centre.toArray().map(v => +v.toFixed(6));
    const length = height + over;
    if (geom.type === 'box') return { pos, size: [s[0] ?? 0.005, s[1] ?? 0.005, length / 2], quat: mjQuat };
    return { pos, size: [s[0] ?? 0.005, length / 2], quat: mjQuat };
  }

  if (geom.type === 'sphere') {
    // A scoop, not a bore: a sphere has no length to run, so it is always
    // blind. Its deepest point sits at the depth asked for, which puts its
    // centre most of a radius short of that.
    const r = Math.max(1e-6, s[0] ?? 0.005);
    // Deeper than its own diameter is a hole that has left the ball behind: the
    // sphere would stop short of the surface and cut a bubble inside the part.
    const depth = Math.min(Math.max(geom.cutDepth || r, 1e-6), 2 * r);
    const centre = entry.clone().addScaledVector(n, r - depth);
    return { pos: centre.toArray().map(v => +v.toFixed(6)), size: [r], quat: mjQuat };
  }

  // Through, or in by the depth asked for. Through is measured from the surface
  // to the far side of the part and then some, so both ends are clear of it
  // however thick the part turned out to be.
  // Anchored inside: from the point out to where it leaves the part, plus
  // `cutDepth` beyond the point. See `cutInside`.
  const through = !inside && !(geom.cutDepth && geom.cutDepth > 0);
  const reach = inside ? inside.distance + Math.max(0, geom.cutDepth || 0)
    : through ? (under?.thickness ?? 0) + over : geom.cutDepth!;
  const length = reach + over;
  const centre = entry.clone().addScaledVector(n, (over - reach) / 2);
  const pos = centre.toArray().map(v => +v.toFixed(6));

  if (geom.type === 'box') {
    // The two cross-section numbers are the slot's own width and breadth, in
    // its own frame — they turn with it rather than staying world X and Y.
    return { pos, size: [s[0] ?? 0.005, s[1] ?? 0.005, length / 2], quat: mjQuat };
  }
  return { pos, size: [s[0] ?? 0.005, length / 2], quat: mjQuat };
}

/**
 * A cut standing on an axis instead of on its face: a groove round a bore or a
 * boss. Centred on the axis at `cutAt`'s height along it, its own +Z down the
 * axis, as long as the groove is wide — the size is set where it is made, by
 * the bore or boss it goes round, so only the pose is worked out here.
 */
function axialCut(geom: SceneGeom): Partial<SceneGeom> {
  const [px, py, pz, dx, dy, dz] = geom.cutAxis!;
  const d = new THREE.Vector3(dx, dy, dz).normalize();
  const p = new THREE.Vector3(px, py, pz);
  const at = new THREE.Vector3(...((geom.cutAt ?? [px, py, pz]) as [number, number, number]));
  const centre = p.addScaledVector(d, at.clone().sub(p).dot(d));
  const quat = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, 1), d);
  return {
    pos: centre.toArray().map((v) => +v.toFixed(6)),
    quat: [quat.w, quat.x, quat.y, quat.z].map((v) => +v.toFixed(9)),
  };
}

/**
 * The depth a cut is set to, in metres, as the panel should show it — the
 * length of the hole, never the length of the cutter.
 */
export function cutDepthOf(node: SceneNode, geom: SceneGeom): number {
  if (geom.cutDepth && geom.cutDepth > 0) return geom.cutDepth;
  if (geom.csg === 'union') return 0;
  const under = surfaceUnder(node, geom.cutAt ?? [0, 0, 0], geom.cutNormal ?? [0, 0, 1]);
  return under ? under.thickness : 0;
}

/**
 * Brings a body's cuts back into agreement with the part they cut into.
 *
 * "10 mm into that face" has to go on meaning that after the face moves, or it
 * was never a statement about the part — only a way of arriving at a number
 * once. Push the top of a block up by 20 mm and an unreconciled cut stays where
 * it was in space, which is no longer a hole at all: it is a sealed void 20 mm
 * under the surface, and nothing in the viewport shows it.
 *
 * Only cuts that carry a direction are touched. A negative authored by hand — a
 * preset, an older scene, an agent placing a shape by coordinates — has no such
 * intent to honour, and its numbers are left exactly alone.
 *
 * Returns whether anything moved, so a caller can skip a recompile.
 */
export function reconcileCuts(node: SceneNode): boolean {
  // Bosses too: a union that carries a direction is stood on a face the same
  // way a hole is sunk into one, and has to follow that face the same way.
  const cuts = (node.geoms || []).filter(g => (g.csg === 'difference' || g.csg === 'union') && !g.csgDerived && g.cutNormal);
  if (cuts.length === 0) return false;

  let changed = false;
  for (const geom of cuts) {
    const next = cutGeometry(node, geom);
    if (!next) continue;
    // The anchor follows the surface too, so the next reconcile measures from
    // where the material is now rather than from where it used to be.
    // Not an anchor inside the part, which is where it is meant to be.
    const under = geom.cutInside ? null : surfaceUnder(node, geom.cutAt ?? [0, 0, 0], geom.cutNormal!, geom);
    if (under && !next.cutAt) geom.cutAt = under.entry.map(v => +v.toFixed(6));

    const same = (a: number[] | undefined, b: number[] | undefined) =>
      !b || (!!a && a.length === b.length && b.every((v, i) => Math.abs(v - (a[i] ?? 0)) < 1e-9));
    if (same(geom.pos, next.pos) && same(geom.size, next.size) && same(geom.quat, next.quat)
      && same(geom.renderVertices, next.renderVertices)) continue;
    Object.assign(geom, next);
    changed = true;
  }
  return changed;
}

// ---------------------------------------------------------------------------
// Mesh measurement
// ---------------------------------------------------------------------------

/**
 * Signed volume and volume centroid of a closed triangle mesh, by summing the
 * signed tetrahedra each face makes with the origin. Vertices flat, any space.
 */
export function meshVolumeAndCentroid(verts: number[], faces: number[]): { volume: number; centroid: number[] } {
  let vol = 0;
  const c = [0, 0, 0];
  for (let i = 0; i < faces.length; i += 3) {
    const a = faces[i] * 3, b = faces[i + 1] * 3, d = faces[i + 2] * 3;
    const ax = verts[a], ay = verts[a + 1], az = verts[a + 2];
    const bx = verts[b], by = verts[b + 1], bz = verts[b + 2];
    const cx = verts[d], cy = verts[d + 1], cz = verts[d + 2];
    // (a x b) . c / 6
    const v = (ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx)) / 6;
    vol += v;
    c[0] += v * (ax + bx + cx) / 4;
    c[1] += v * (ay + by + cy) / 4;
    c[2] += v * (az + bz + cz) / 4;
  }
  if (Math.abs(vol) < 1e-12) return { volume: 0, centroid: [0, 0, 0] };
  return { volume: Math.abs(vol), centroid: [c[0] / vol, c[1] / vol, c[2] / vol] };
}

// ---------------------------------------------------------------------------
// Convex hull
// ---------------------------------------------------------------------------

export interface Hull {
  verts: number[];  // flat, in the input space
  faces: number[];  // triangle indices, CCW outward
  volume: number;
  centroid: number[];
}

/**
 * Convex hull of a point cloud as an indexed triangle mesh. ConvexHull yields
 * arbitrary convex polygons; each is fan-triangulated, which is valid because a
 * convex polygon's fan from any of its vertices stays inside it.
 */
export function convexHullOf(points: number[][]): Hull | null {
  if (points.length < 4) return null;
  let hull: ConvexHull;
  try {
    hull = new ConvexHull().setFromPoints(points.map(p => new THREE.Vector3(p[0], p[1], p[2])));
  } catch {
    return null; // degenerate (coplanar) clouds throw
  }
  if (!hull.faces || hull.faces.length < 4) return null;

  const verts: number[] = [];
  const faces: number[] = [];
  const index = new Map<string, number>();
  const idxOf = (v: THREE.Vector3) => {
    const key = `${v.x.toFixed(6)},${v.y.toFixed(6)},${v.z.toFixed(6)}`;
    let i = index.get(key);
    if (i === undefined) {
      i = verts.length / 3;
      verts.push(v.x, v.y, v.z);
      index.set(key, i);
    }
    return i;
  };

  for (const face of hull.faces) {
    const ring: number[] = [];
    let edge = face.edge;
    do {
      ring.push(idxOf(edge.head().point));
      edge = edge.next;
    } while (edge !== face.edge);
    for (let i = 1; i < ring.length - 1; i++) {
      if (ring[0] !== ring[i] && ring[i] !== ring[i + 1] && ring[0] !== ring[i + 1]) {
        faces.push(ring[0], ring[i], ring[i + 1]);
      }
    }
  }
  if (faces.length < 12) return null; // fewer than 4 triangles isn't a solid
  const { volume, centroid } = meshVolumeAndCentroid(verts, faces);
  if (volume < 1e-12) return null;
  return { verts, faces, volume, centroid };
}

// ---------------------------------------------------------------------------
// Hole axis detection
// ---------------------------------------------------------------------------

/**
 * The interval a geom projects onto a direction — its exact extent along `d`,
 * via each primitive's support function.
 *
 * Deliberately not the projection of the geom's AABB: for an obliquely rotated
 * cylinder the AABB is far fatter than the cylinder in the directions across its
 * axis, which makes a legitimately rotated hole look as though it spans the solid
 * sideways too, and get rejected.
 */
export function supportInterval(g: SceneGeom, d: THREE.Vector3): { lo: number; hi: number } | null {
  const s = g.size || [];
  const r = s[0] ?? 0.1;

  if (g.type === 'mesh') {
    const v = g.renderVertices ?? yupToZup(g.vertices);
    if (!v || v.length === 0) return null;
    const off = g.pos || [0, 0, 0];
    let lo = Infinity, hi = -Infinity;
    for (let i = 0; i < v.length; i += 3) {
      const t = (v[i] + (off[0] || 0)) * d.x + (v[i + 1] + (off[1] || 0)) * d.y + (v[i + 2] + (off[2] || 0)) * d.z;
      if (t < lo) lo = t;
      if (t > hi) hi = t;
    }
    return { lo, hi };
  }

  let m = geomMatrix(g);
  let halfLen = s[1] ?? r;
  if (g.fromto && g.fromto.length >= 6 && (g.type === 'cylinder' || g.type === 'capsule')) {
    const f = fromtoFrame(g.fromto);
    m = f.matrix;
    halfLen = f.halfLen;
  }
  const centre = new THREE.Vector3().setFromMatrixPosition(m).dot(d);
  // Columns of the rotation part: the geom's local axes, in body space.
  const e = m.elements;
  const ax = new THREE.Vector3(e[0], e[1], e[2]);
  const ay = new THREE.Vector3(e[4], e[5], e[6]);
  const az = new THREE.Vector3(e[8], e[9], e[10]);

  let radius: number;
  switch (g.type) {
    case 'box':
      radius = Math.abs(r * ax.dot(d)) + Math.abs((s[1] ?? r) * ay.dot(d)) + Math.abs((s[2] ?? r) * az.dot(d));
      break;
    case 'sphere':
      radius = r;
      break;
    case 'ellipsoid':
      radius = Math.hypot(r * ax.dot(d), (s[1] ?? r) * ay.dot(d), (s[2] ?? r) * az.dot(d));
      break;
    case 'cylinder': {
      const along = az.dot(d);
      radius = Math.abs(halfLen * along) + r * Math.sqrt(Math.max(0, 1 - along * along));
      break;
    }
    case 'capsule':
      // The end caps contribute their full radius in every direction.
      radius = Math.abs(halfLen * az.dot(d)) + r;
      break;
    default:
      return null;
  }
  return { lo: centre - radius, hi: centre + radius };
}

/**
 * The axis a hole runs along: the one on which a negative geom fully SPANS the
 * solid, i.e. goes right through it and out the other side.
 *
 * This deliberately does not use "the negative's longest axis". A hole through a
 * thin plate is wider than it is deep — the ring in the boolean_shapes preset
 * subtracts a 0.062-radius ellipsoid only 0.05 deep — so the longest axis of the
 * negative is across the hole, not along it, and slicing about it would fill the
 * hole back in. Piercing is the property that actually defines a hole.
 *
 * Returns null when nothing pierces: a negative wholly inside the solid is a
 * sealed cavity and a negative that only bites into one face is a notch. Neither
 * has an axis to decompose about, and the caller falls back to colliding the
 * source primitives.
 */
export function detectHoleAxis(node: SceneNode): { origin: number[]; axis: number[] } | null {
  const negatives = csgSourceGeoms(node).filter(isNegative);
  if (negatives.length === 0) return null;

  const host = positiveBounds(node);
  if (!host) return null;

  const axisFor = (i: number) => [i === 0 ? 1 : 0, i === 1 ? 1 : 0, i === 2 ? 1 : 0];
  const forced = node.csgHoleAxis;

  // An explicit choice wins, but still needs a negative to centre the slicing on:
  // pick the largest, as below.
  const bySize = negatives
    .map(g => ({ g, b: geomBounds(g) }))
    .filter((x): x is { g: SceneGeom; b: { min: number[]; max: number[] } } => !!x.b)
    .sort((a, b) => {
      const vol = (x: { min: number[]; max: number[] }) =>
        (x.max[0] - x.min[0]) * (x.max[1] - x.min[1]) * (x.max[2] - x.min[2]);
      return vol(b.b) - vol(a.b);
    });
  if (bySize.length === 0) return null;

  if (forced && forced !== 'auto') {
    const i = forced === 'x' ? 0 : forced === 'y' ? 1 : 2;
    return { origin: bySize[0].g.pos ? [...bySize[0].g.pos!] : [0, 0, 0], axis: axisFor(i) };
  }

  // The solid's extent along a direction: the union of its positives' intervals.
  const hostInterval = (d: THREE.Vector3) => {
    let lo = Infinity, hi = -Infinity;
    for (const g of csgSourceGeoms(node)) {
      if (!isPositive(g)) continue;
      const iv = supportInterval(g, d);
      if (!iv) continue;
      if (iv.lo < lo) lo = iv.lo;
      if (iv.hi > hi) hi = iv.hi;
    }
    return lo <= hi ? { lo, hi } : null;
  };

  const EPS = 1e-9;
  const spans = (g: SceneGeom, d: THREE.Vector3) => {
    const n = supportInterval(g, d);
    const h = hostInterval(d);
    if (!n || !h) return false;
    return n.lo <= h.lo + EPS && n.hi >= h.hi - EPS;
  };

  // Source order breaks ties, so a body with several shafts (the hollow cube has
  // three) decomposes about the first one declared — documented, not arbitrary.
  for (const g of negatives) {
    // The negative's OWN axes come first — for a cylinder or capsule, local +Z is
    // the direction it was built to cut along, and testing it means an obliquely
    // rotated hole is still found. Body axes follow as the fallback.
    const rot = g.quat ? quatToMatrix(g.quat)
      : g.euler ? eulerDegToMatrix(g.euler)
      : (g.fromto && g.fromto.length >= 6 && (g.type === 'cylinder' || g.type === 'capsule'))
        ? new THREE.Matrix4().extractRotation(fromtoFrame(g.fromto).matrix)
        : new THREE.Matrix4();

    const candidates: THREE.Vector3[] = [];
    for (const local of [[0, 0, 1], [1, 0, 0], [0, 1, 0]]) {
      candidates.push(new THREE.Vector3(local[0], local[1], local[2]).applyMatrix4(rot).normalize());
    }
    for (const a of [2, 0, 1]) {
      const v = new THREE.Vector3(...(axisFor(a) as [number, number, number]));
      if (!candidates.some(c => Math.abs(c.dot(v)) > 0.999)) candidates.push(v);
    }

    for (const d of candidates) {
      if (!spans(g, d)) continue;

      // A HOLE spans exactly one direction: material has to remain all around it.
      // Spanning two means the negative removes an entire end of the solid — a
      // chop or a slot, not a hole. (The chopped cone's cutting box spans the
      // cone in both x and y, and slicing about either would be nonsense.)
      const p0 = new THREE.Vector3(1, 0, 0);
      if (Math.abs(d.dot(p0)) > 0.9) p0.set(0, 1, 0);
      p0.sub(d.clone().multiplyScalar(d.dot(p0))).normalize();
      const p1 = new THREE.Vector3().crossVectors(d, p0).normalize();
      if (spans(g, p0) || spans(g, p1)) continue;

      return { origin: g.pos ? [...g.pos] : [0, 0, 0], axis: [d.x, d.y, d.z] };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Sector decomposition
// ---------------------------------------------------------------------------

/**
 * Finds interior planes perpendicular to `a` where an annular step shelf (a
 * bearing pocket ledge, counterbore floor or nut-trap seat) wraps all the way
 * around the hole axis.
 *
 * Without splitting at those planes, a single sector's convex hull bridges
 * straight from the narrower shaft rim to the wider pocket rim and turns a
 * flat bearing seat into a cone. Requiring horizontal facets across all four
 * quadrants around `origin` picks up hex and round pockets alike while ignoring
 * the flat roof of a single cross-slot or a smooth torus.
 */
function detectAxialSteps(
  P: THREE.Vector3[],
  faces: number[],
  t: Float64Array,
  a: THREE.Vector3,
  u: THREE.Vector3,
  v: THREE.Vector3,
): number[] {
  let tMin = Infinity, tMax = -Infinity;
  for (let i = 0; i < t.length; i++) {
    if (t[i] < tMin) tMin = t[i];
    if (t[i] > tMax) tMax = t[i];
  }
  const margin = MIN_COLLIDER_THICKNESS * 2;
  if (tMax - tMin <= margin * 2) return [];

  const clusters: Array<{ sumT: number; count: number; quads: number }> = [];
  for (let i = 0; i < faces.length; i += 3) {
    const i0 = faces[i], i1 = faces[i + 1], i2 = faces[i + 2];
    const t0 = t[i0], t1 = t[i1], t2 = t[i2];
    if (Math.abs(t0 - t1) > 1e-5 || Math.abs(t1 - t2) > 1e-5) continue;
    const tm = (t0 + t1 + t2) / 3;
    if (tm <= tMin + margin || tm >= tMax - margin) continue;

    const p0 = P[i0], p1 = P[i1], p2 = P[i2];
    const ex = p1.x - p0.x, ey = p1.y - p0.y, ez = p1.z - p0.z;
    const fx = p2.x - p0.x, fy = p2.y - p0.y, fz = p2.z - p0.z;
    const nx = ey * fz - ez * fy, ny = ez * fx - ex * fz, nz = ex * fy - ey * fx;
    const len = Math.hypot(nx, ny, nz);
    if (len < 1e-10) continue;
    if (Math.abs((nx * a.x + ny * a.y + nz * a.z) / len) < 0.995) continue;

    const cx = (p0.x + p1.x + p2.x) / 3;
    const cy = (p0.y + p1.y + p2.y) / 3;
    const cz = (p0.z + p1.z + p2.z) / 3;
    const cu = cx * u.x + cy * u.y + cz * u.z;
    const cv = cx * v.x + cy * v.y + cz * v.z;
    const qBit = 1 << ((cu >= 0 ? 1 : 0) | (cv >= 0 ? 2 : 0));

    let bucket = clusters.find(c => Math.abs(c.sumT / c.count - tm) <= 1e-4);
    if (!bucket) {
      bucket = { sumT: 0, count: 0, quads: 0 };
      clusters.push(bucket);
    }
    bucket.sumT += tm;
    bucket.count += 1;
    bucket.quads |= qBit;
  }

  const raw = clusters
    .filter(c => c.count >= 6 && c.quads === 0b1111)
    .map(c => c.sumT / c.count)
    .sort((x, y) => x - y);

  const steps: number[] = [];
  for (const s of raw) {
    if (steps.length === 0 || s - steps[steps.length - 1] >= margin) {
      steps.push(s);
    }
  }
  return steps;
}

/**
 * Clips `(P, faces)` to the axial slab `tLo <= P·a <= tHi`, keeping only
 * triangles that enter the open interior `(tLo, tHi)` so a horizontal step
 * shelf at `t = tLo` or `t = tHi` does not drag the wider bore's vertices
 * into the narrower bore's point cloud.
 */
function clipMeshToAxialSlab(
  P: THREE.Vector3[],
  faces: number[],
  t: Float64Array,
  tLo: number,
  tHi: number,
): { slabP: THREE.Vector3[]; slabFaces: number[] } {
  const SLAB_EPS = 1e-6;
  const clipHalfspace = (
    pts: Array<{ p: THREE.Vector3; t: number }>,
    planeT: number,
    keepAbove: boolean,
  ) => {
    const res: Array<{ p: THREE.Vector3; t: number }> = [];
    for (let i = 0; i < pts.length; i++) {
      const cur = pts[i], nxt = pts[(i + 1) % pts.length];
      const curIn = keepAbove ? cur.t >= planeT - 1e-9 : cur.t <= planeT + 1e-9;
      const nxtIn = keepAbove ? nxt.t >= planeT - 1e-9 : nxt.t <= planeT + 1e-9;
      if (curIn) res.push(cur);
      if (curIn !== nxtIn && Math.abs(nxt.t - cur.t) > 1e-12) {
        const alpha = (planeT - cur.t) / (nxt.t - cur.t);
        res.push({ p: cur.p.clone().lerp(nxt.p, alpha), t: planeT });
      }
    }
    return res;
  };

  const slabP: THREE.Vector3[] = [];
  const slabFaces: number[] = [];
  for (let i = 0; i < faces.length; i += 3) {
    const i0 = faces[i], i1 = faces[i + 1], i2 = faces[i + 2];
    const t0 = t[i0], t1 = t[i1], t2 = t[i2];
    if (Math.max(t0, t1, t2) <= tLo + SLAB_EPS || Math.min(t0, t1, t2) >= tHi - SLAB_EPS) continue;

    let poly: Array<{ p: THREE.Vector3; t: number }> = [
      { p: P[i0], t: t0 },
      { p: P[i1], t: t1 },
      { p: P[i2], t: t2 },
    ];
    if (tLo > -Infinity) poly = clipHalfspace(poly, tLo, true);
    if (tHi < Infinity && poly.length >= 3) poly = clipHalfspace(poly, tHi, false);
    if (poly.length < 3) continue;

    const base = slabP.length;
    for (const v of poly) slabP.push(v.p);
    for (let k = 1; k + 1 < poly.length; k++) {
      slabFaces.push(base, base + k, base + k + 1);
    }
  }
  return { slabP, slabFaces };
}

/**
 * Slices a mesh into `sectors` angular wedges about `axis` through `origin` and
 * returns the convex hull of each wedge.
 *
 * Each wedge's point cloud is its own vertices PLUS the points where mesh edges
 * cross the two bounding half-planes. Those crossing points are shared exactly
 * with the neighbouring wedge, so adjacent hulls meet face-to-face instead of
 * leaving a V-shaped gap along every boundary.
 *
 * When the bore has coaxial steps (a bearing pocket, counterbore or nut trap),
 * the mesh is first split along the step planes so each axial tier is hulled on
 * its own and the flat step ledge stays open instead of being bridged by a cone.
 */
export function decomposeAroundAxis(
  verts: number[],
  faces: number[],
  origin: number[],
  axis: number[],
  sectors: number,
  axialSteps?: number[],
): Hull[] {
  const n = Math.max(3, Math.floor(sectors));
  const a = new THREE.Vector3(axis[0], axis[1], axis[2]).normalize();
  const o = new THREE.Vector3(origin[0], origin[1], origin[2]);
  // Any two directions perpendicular to the axis; the sector boundaries are
  // arbitrary in absolute terms, only their spacing matters.
  const u = new THREE.Vector3(1, 0, 0);
  if (Math.abs(a.dot(u)) > 0.9) u.set(0, 1, 0);
  u.sub(a.clone().multiplyScalar(a.dot(u))).normalize();
  const v = new THREE.Vector3().crossVectors(a, u).normalize();

  const delta = (Math.PI * 2) / n;
  // Inward normals of the two half-planes bounding sector s. Valid as an
  // intersection-of-two-halfspaces test only while the wedge is under 180°,
  // hence n >= 3.
  const normals: THREE.Vector3[] = [];
  for (let s = 0; s <= n; s++) {
    const ang = s * delta;
    normals.push(
      u.clone().multiplyScalar(-Math.sin(ang)).add(v.clone().multiplyScalar(Math.cos(ang)))
    );
  }

  const P: THREE.Vector3[] = [];
  const t = new Float64Array(verts.length / 3);
  for (let i = 0; i < verts.length; i += 3) {
    const p = new THREE.Vector3(verts[i] - o.x, verts[i + 1] - o.y, verts[i + 2] - o.z);
    P.push(p);
    t[P.length - 1] = p.dot(a);
  }

  const steps = axialSteps !== undefined
    ? [...axialSteps].sort((x, y) => x - y)
    : detectAxialSteps(P, faces, t, a, u, v);

  const EPS = 1e-9;
  const out: Hull[] = [];

  // Where the axis runs through material. Every sector shares the axis as its
  // inner edge, but a sector's cloud holds only the mesh's vertices and its
  // edges' crossings of the sector's sides — the axis is in none of them
  // unless a vertex sits on it. A cap fanned from a rim vertex (Manifold's and
  // OpenSCAD's cylinders) has none, and a tier cut at a step loses the pole of
  // a cap lying in the cut plane: a lathed funnel's solid spout came out as a
  // ring of wedges round a cone-shaped hole a ball jammed in, and a cup's
  // floor as a cone 0.4 mm thick at the middle. So the axis is put back where
  // it is inside the part: where it pierces the surface, and at each tier's
  // bounds when the material carries on across them.
  let tMin = Infinity, tMax = -Infinity;
  for (let i = 0; i < t.length; i++) { if (t[i] < tMin) tMin = t[i]; if (t[i] > tMax) tMax = t[i]; }
  const nudge = Math.max(1e-9, (tMax - tMin) * 1e-6);
  const piercings = axisPiercings(P, faces, t, u, v);
  const onAxis = (tt: number) => a.clone().multiplyScalar(tt);
  const axisPointsFor = (tLo: number, tHi: number): THREE.Vector3[] => {
    const pts: THREE.Vector3[] = [];
    // Inside the tier: the surface's own points, which bound the material.
    for (const tt of piercings) if (tt > tLo + nudge && tt < tHi - nudge) pts.push(onAxis(tt));
    // At a bound, only when the material on this side of it reaches the
    // axis: a cup's floor top belongs to the floor's tier, never the bore's.
    const step = Math.min(nudge, Number.isFinite(tLo) && Number.isFinite(tHi) ? (tHi - tLo) / 4 : nudge);
    if (Number.isFinite(tLo) && windingAt(P, faces, onAxis(tLo + step)) > 0.5) pts.push(onAxis(tLo));
    if (Number.isFinite(tHi) && windingAt(P, faces, onAxis(tHi - step)) > 0.5) pts.push(onAxis(tHi));
    return pts;
  };

  const sliceSlab = (slabP: THREE.Vector3[], slabFaces: number[], axisPts: THREE.Vector3[] = []) => {
    if (slabP.length < 4 || slabFaces.length < 3) return;
    // Signed distance of every vertex to every boundary plane, computed once.
    const dist: Float64Array[] = normals.map(nn => {
      const d = new Float64Array(slabP.length);
      for (let i = 0; i < slabP.length; i++) d[i] = slabP[i].dot(nn);
      return d;
    });

    const clouds: number[][][] = Array.from({ length: n }, () => []);

    // Vertices land in the sector whose two half-planes they're both inside of.
    for (let i = 0; i < slabP.length; i++) {
      for (let s = 0; s < n; s++) {
        if (dist[s][i] >= -EPS && dist[s + 1][i] <= EPS) {
          clouds[s].push([slabP[i].x, slabP[i].y, slabP[i].z]);
        }
      }
    }

    // Unique mesh edges, so a boundary crossing is only computed once per edge.
    const edges = new Set<number>();
    const pushEdge = (i: number, j: number) => edges.add(i < j ? i * slabP.length + j : j * slabP.length + i);
    for (let i = 0; i < slabFaces.length; i += 3) {
      pushEdge(slabFaces[i], slabFaces[i + 1]);
      pushEdge(slabFaces[i + 1], slabFaces[i + 2]);
      pushEdge(slabFaces[i + 2], slabFaces[i]);
    }

    for (const key of edges) {
      const i = Math.floor(key / slabP.length), j = key % slabP.length;
      for (let b = 0; b < n; b++) {
        const di = dist[b][i], dj = dist[b][j];
        if ((di > EPS && dj < -EPS) || (di < -EPS && dj > EPS)) {
          const frac = di / (di - dj);
          const p = slabP[i].clone().lerp(slabP[j], frac);
          // A crossing of boundary b belongs to the two sectors that share it —
          // but only if it's within their OTHER bound, since a plane is infinite
          // while the wedge is not.
          const prev = (b - 1 + n) % n;
          const pt = [p.x, p.y, p.z];
          if (p.dot(normals[b + 1]) <= EPS) clouds[b].push(pt);
          if (p.dot(normals[prev]) >= -EPS) clouds[prev].push(pt);
        }
      }
    }

    // The axis is on both sides of every sector.
    for (const p of axisPts) for (const cloud of clouds) if (cloud.length) cloud.push([p.x, p.y, p.z]);

    for (const cloud of clouds) {
      const hull = convexHullOf(cloud);
      if (!hull) continue;
      // Back into the mesh's own frame (the clouds were built relative to origin).
      for (let i = 0; i < hull.verts.length; i += 3) {
        hull.verts[i] += o.x;
        hull.verts[i + 1] += o.y;
        hull.verts[i + 2] += o.z;
      }
      hull.centroid = [hull.centroid[0] + o.x, hull.centroid[1] + o.y, hull.centroid[2] + o.z];
      out.push(hull);
    }
  };

  if (steps.length === 0) {
    sliceSlab(P, faces, axisPointsFor(-Infinity, Infinity));
  } else {
    const bounds = [-Infinity, ...steps, Infinity];
    for (let k = 0; k + 1 < bounds.length; k++) {
      const { slabP, slabFaces } = clipMeshToAxialSlab(P, faces, t, bounds[k], bounds[k + 1]);
      sliceSlab(slabP, slabFaces, axisPointsFor(bounds[k], bounds[k + 1]));
    }
  }
  return out;
}

/**
 * Where the axis (through the origin along `a`, with `u` and `v` across it)
 * meets the surface, as positions along it. A triangle the axis only grazes
 * at an edge or a corner counts too, more than once perhaps: these are points
 * on the surface, not a parity.
 */
function axisPiercings(P: THREE.Vector3[], faces: number[], t: Float64Array, u: THREE.Vector3, v: THREE.Vector3): number[] {
  const pu = new Float64Array(P.length), pv = new Float64Array(P.length);
  for (let i = 0; i < P.length; i++) { pu[i] = P[i].dot(u); pv[i] = P[i].dot(v); }
  const hits: number[] = [];
  for (let f = 0; f < faces.length; f += 3) {
    const i0 = faces[f], i1 = faces[f + 1], i2 = faces[f + 2];
    const x0 = pu[i0], y0 = pv[i0], x1 = pu[i1], y1 = pv[i1], x2 = pu[i2], y2 = pv[i2];
    const den = (y1 - y2) * (x0 - x2) + (x2 - x1) * (y0 - y2);
    const scale = Math.max(Math.abs(x0), Math.abs(y0), Math.abs(x1), Math.abs(y1), Math.abs(x2), Math.abs(y2));
    if (!(Math.abs(den) > 1e-12 * scale * scale)) continue; // edge-on to the axis
    const w0 = ((y1 - y2) * (0 - x2) + (x2 - x1) * (0 - y2)) / den;
    const w1 = ((y2 - y0) * (0 - x2) + (x0 - x2) * (0 - y2)) / den;
    const w2 = 1 - w0 - w1;
    const e = -1e-9;
    if (w0 < e || w1 < e || w2 < e) continue;
    hits.push(w0 * t[i0] + w1 * t[i1] + w2 * t[i2]);
  }
  return hits.sort((p, q) => p - q);
}

/**
 * The winding number of a closed mesh about a point: 1 inside an outward
 * mesh, 0 outside, by solid angle (Van Oosterom and Strackee), so a point
 * lined up with edges and corners is no harder than any other. Read as a
 * magnitude, so a mesh wound inward answers the same.
 */
function windingAt(P: THREE.Vector3[], faces: number[], q: THREE.Vector3): number {
  let total = 0;
  for (let f = 0; f < faces.length; f += 3) {
    const a = P[faces[f]], b = P[faces[f + 1]], c = P[faces[f + 2]];
    const ax = a.x - q.x, ay = a.y - q.y, az = a.z - q.z;
    const bx = b.x - q.x, by = b.y - q.y, bz = b.z - q.z;
    const cx = c.x - q.x, cy = c.y - q.y, cz = c.z - q.z;
    const la = Math.hypot(ax, ay, az), lb = Math.hypot(bx, by, bz), lc = Math.hypot(cx, cy, cz);
    const det = ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx);
    const div = la * lb * lc + (ax * bx + ay * by + az * bz) * lc + (ax * cx + ay * cy + az * cz) * lb + (bx * cx + by * cy + bz * cz) * la;
    total += 2 * Math.atan2(det, div);
  }
  return Math.abs(total / (4 * Math.PI));
}

// ---------------------------------------------------------------------------
// Collider soundness
// ---------------------------------------------------------------------------

/**
 * MuJoCo runs qhull over every mesh collider when the model is compiled, and a
 * hull that is not a genuine 3D solid — a wafer, a shard, three near-collinear
 * points — makes qhull call abort() inside native code. That abort tears down
 * the wasm heap, so every LATER compile in the session dies with "Could not
 * allocate memory", including a scene holding nothing but a sphere. There is no
 * recovering from it at runtime, so a degenerate sector must never be emitted.
 *
 * Thresholds are absolute, in metres, picked for the range of parts this app
 * handles (a few millimetres up to a couple of metres):
 *
 *  - MIN_COLLIDER_THICKNESS (0.2 mm). "Thickness" here is 2V/S, which is the
 *    slab thickness for a thin slab and 2R/3 for a sphere — a cheap,
 *    orientation-independent measure of how far the hull is from flat (a
 *    coplanar or collinear cloud drives it to zero). 0.2 mm sits an order of
 *    magnitude below the thinnest wall anyone machines or prints here (~1 mm)
 *    and an order of magnitude above the slivers that trigger the abort (the
 *    reported crash had a 0.06 mm piece). Contact against a sheet thinner than
 *    this is meaningless anyway.
 *  - MIN_COLLIDER_ASPECT (1/1000). A long shard can clear the absolute floor
 *    and still be numerically hopeless, so the thickness must also be at least
 *    a thousandth of the piece's own diagonal. qhull works at roughly 1e-7
 *    relative precision, so 1e-3 leaves four orders of headroom.
 *  - MIN_COLLIDER_VOLUME (1e-10 m^3 = 0.1 mm^3). A 3 mm cube split into 16
 *    sectors still gives ~1.7e-9 m^3 apiece, so this only catches true
 *    nothings rather than small-but-real parts.
 *  - At least four distinct vertices, since fewer cannot bound a volume at all.
 */
export const MIN_COLLIDER_THICKNESS = 2e-4;
export const MIN_COLLIDER_ASPECT = 1e-3;
export const MIN_COLLIDER_VOLUME = 1e-10;

/** Total area of a triangle mesh's faces. */
function meshSurfaceArea(verts: number[], faces: number[]): number {
  let area = 0;
  for (let i = 0; i < faces.length; i += 3) {
    const a = faces[i] * 3, b = faces[i + 1] * 3, c = faces[i + 2] * 3;
    const ux = verts[b] - verts[a], uy = verts[b + 1] - verts[a + 1], uz = verts[b + 2] - verts[a + 2];
    const vx = verts[c] - verts[a], vy = verts[c + 1] - verts[a + 1], vz = verts[c + 2] - verts[a + 2];
    const cx = uy * vz - uz * vy, cy = uz * vx - ux * vz, cz = ux * vy - uy * vx;
    area += Math.hypot(cx, cy, cz) / 2;
  }
  return area;
}

export interface ColliderSoundness {
  vertexCount: number;
  volume: number;
  /** 2V/S — slab thickness for a slab, 2R/3 for a sphere, ~0 for anything flat. */
  thickness: number;
  /** AABB diagonal, the piece's own scale. */
  diameter: number;
  /** Shortest AABB side. */
  minExtent: number;
  degenerate: boolean;
  reason?: 'vertices' | 'volume' | 'thickness' | 'extent' | 'aspect';
}

/** Measures whether a hull is a collider MuJoCo can safely run qhull over. */
export function colliderSoundness(hull: { verts: number[]; faces: number[]; volume?: number }): ColliderSoundness {
  const { verts, faces } = hull;
  const vertexCount = verts.length / 3;
  const volume = hull.volume ?? meshVolumeAndCentroid(verts, faces).volume;
  const area = meshSurfaceArea(verts, faces);
  const thickness = area > 0 ? (2 * volume) / area : 0;

  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < verts.length; i += 3) {
    if (verts[i] < minX) minX = verts[i];
    if (verts[i] > maxX) maxX = verts[i];
    if (verts[i + 1] < minY) minY = verts[i + 1];
    if (verts[i + 1] > maxY) maxY = verts[i + 1];
    if (verts[i + 2] < minZ) minZ = verts[i + 2];
    if (verts[i + 2] > maxZ) maxZ = verts[i + 2];
  }
  const dx = vertexCount ? maxX - minX : 0;
  const dy = vertexCount ? maxY - minY : 0;
  const dz = vertexCount ? maxZ - minZ : 0;
  const diameter = Math.hypot(dx, dy, dz);
  const minExtent = Math.min(dx, dy, dz);

  let reason: ColliderSoundness['reason'];
  if (vertexCount < 4) reason = 'vertices';
  else if (!(volume >= MIN_COLLIDER_VOLUME)) reason = 'volume';
  else if (!(thickness >= MIN_COLLIDER_THICKNESS)) reason = 'thickness';
  else if (!(minExtent >= MIN_COLLIDER_THICKNESS)) reason = 'extent';
  else if (!(thickness >= MIN_COLLIDER_ASPECT * diameter)) reason = 'aspect';

  return { vertexCount, volume, thickness, diameter, minExtent, degenerate: !!reason, reason };
}

/** True if emitting this hull as a mesh collider risks aborting MuJoCo. */
export function isDegenerateCollider(hull: { verts: number[]; faces: number[]; volume?: number }): boolean {
  return colliderSoundness(hull).degenerate;
}

/**
 * Drops the sectors that are not genuine convex solids. The volume they carried
 * is not lost: callers re-normalise mass over the survivors, so the body keeps
 * its authored weight.
 */
export function usableColliderHulls<T extends { verts: number[]; faces: number[]; volume?: number }>(hulls: T[]): T[] {
  return hulls.filter(h => !isDegenerateCollider(h));
}

/** What a collider geom inherits from the geom it was decomposed from. */
export interface ColliderTemplate {
  rgba?: number[];
  /** Contact filtering: pieces of a geom kept off a mechanism's other parts stay off them. */
  contype?: number;
  conaffinity?: number;
  condim?: number;
  friction?: number[];
  solref?: number[];
  solimp?: number[];
}

/** The contact properties a collider inherits from the geom it came from. */
export function colliderTemplateOf(g: SceneGeom | undefined, rgba: number[]): ColliderTemplate {
  return {
    rgba,
    contype: g?.contype,
    conaffinity: g?.conaffinity,
    condim: g?.condim,
    friction: g?.friction,
    solref: g?.solref,
    solimp: g?.solimp,
  };
}

/**
 * Turns convex hulls into collider geoms, for both producers: the sector slicer
 * below and the general decomposition in utils/convexDecomposition.ts. The two
 * must not drift, because every rule here is one MuJoCo punishes:
 *
 * - MuJoCo translates every mesh asset so its centre of mass sits at the asset
 *   frame's origin, then places that frame at the geom's pos. So each hull is
 *   pre-centred on its own centroid and hands that centroid back as pos —
 *   otherwise MuJoCo's recentring silently stacks every hull on the body origin.
 * - Mass is shared by hull volume, and the LAST hull takes the rounding
 *   remainder, so the body weighs exactly what was asked for.
 *
 * Callers pass hulls that have already been through usableColliderHulls: a
 * sliver makes qhull abort inside MuJoCo and takes the wasm heap with it.
 */
export function hullsToColliderGeoms(
  hulls: Hull[],
  baseName: string,
  template: ColliderTemplate | undefined,
  totalMass: number,
): SceneGeom[] {
  const totalVol = hulls.reduce((s, h) => s + h.volume, 0);
  if (hulls.length === 0 || !(totalVol > 0)) return [];
  const rgba = template?.rgba ? [...template.rgba] : [0.3, 0.6, 0.9, 1];
  let massLeft = +totalMass.toFixed(8);
  return hulls.map((h, i) => {
    const localZup = translateFlat(h.verts, [-h.centroid[0], -h.centroid[1], -h.centroid[2]]);
    const share = i === hulls.length - 1
      ? massLeft
      : +(totalMass * (h.volume / totalVol)).toFixed(8);
    massLeft = +(massLeft - share).toFixed(8);
    return {
      name: `${baseName}_csg_col${i}`,
      type: 'mesh' as const,
      size: [1],
      pos: [+h.centroid[0].toFixed(6), +h.centroid[1].toFixed(6), +h.centroid[2].toFixed(6)],
      rgba: [...rgba],
      mass: share,
      condim: template?.condim ?? 3,
      ...(template?.contype !== undefined ? { contype: template.contype } : {}),
      ...(template?.conaffinity !== undefined ? { conaffinity: template.conaffinity } : {}),
      ...(template?.friction ? { friction: [...template.friction] } : {}),
      ...(template?.solref ? { solref: [...template.solref] } : {}),
      ...(template?.solimp ? { solimp: [...template.solimp] } : {}),
      vertices: zupArrayToYup(localZup),
      faces: h.faces,
      role: 'collision' as const,
      csgDerived: 'collider' as const,
    };
  });
}

// ---------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------

/**
 * True if this geom would emit a solid into the program at all. Planes have no
 * volume, and a mesh with no faces yet — a lattice body whose cage is still
 * empty — has nothing to emit either.
 */
function emitsSolid(g: SceneGeom): boolean {
  if (g.type === 'plane') return false;
  if (g.type === 'mesh') {
    const v = g.renderVertices ?? g.vertices;
    return !!v && v.length > 0 && !!g.faces && g.faces.length > 0;
  }
  return true;
}

/**
 * A geom's contribution to the boolean's fingerprint.
 *
 * Everything `primitiveToScad` reads, and nothing else. A mesh is summarized by
 * a numeric checksum rather than by its vertices: this runs on EVERY store
 * update for every boolean body, and a lattice mesh is tens of thousands of
 * numbers — serializing them would build a megabyte of string per keystroke to
 * throw it away again.
 */
function geomCsgKey(g: SceneGeom): unknown[] {
  const shape = g.type === 'mesh' ? meshChecksum(g) : g.size;
  const key: unknown[] = [g.type, shape, g.pos, g.quat, g.euler, g.fromto, g.csg ?? 'union', g.role ?? null, g.thread ?? null, g.facets ?? null];
  // Only when set, so that every body without a ring keeps the hash it had.
  if (g.ringInner) key.push(g.ringInner);
  return key;
}

// Every store update checksums every boolean and decomposed mesh (see
// geomCsgKey and collisionHashOf), and a mesh only changes by getting new
// arrays, so the sum is kept against them. See utils/arrayMemo.
const checksums = new PairMemo<string>();
const NO_FACES: number[] = [];

export function meshChecksum(g: SceneGeom): string {
  const v = g.renderVertices ?? g.vertices;
  if (!v) return `0:${g.faces?.length ?? 0}:811c9dc5`;
  return checksums.get(v, g.faces ?? NO_FACES, () => computeMeshChecksum(v, g.faces?.length ?? 0));
}

function computeMeshChecksum(v: number[], faceCount: number): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < v.length; i++) {
    // Rounded to the micron the emitter prints at, so a change too small to
    // reach the .scad source cannot invalidate the mesh that was built from it.
    h ^= Math.round(v[i] * 1e6) | 0;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `${v.length}:${faceCount}:${h.toString(16)}`;
}

/**
 * The total mass stated for a boolean body, if one was: `collisionMass`, the
 * field every decomposed body is weighed by; else a body-level `mass`; else
 * `csgMass`, the older boolean-only name, still read so saved scenes keep
 * their weight. Only csgMass used to count, and the docs named the other two.
 */
export function statedBooleanMass(node: SceneNode): number | undefined {
  const finite = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
  return finite(node.collisionMass) ?? finite((node as { mass?: unknown }).mass) ?? finite(node.csgMass);
}

/**
 * What a boolean body weighs, in kg, given its true volume in m³: a stated
 * mass (statedBooleanMass), else what its solid shapes were said to weigh, else that volume at
 * what it is made of -- the rule every other geom follows, MuJoCo's 1000 kg/m³
 * when nothing is said. It used to fall back to 1 kg flat, so a 5 mm pine
 * plate weighed as much as a bag of sugar.
 */
export function csgMassOf(node: SceneNode, volume: number): number {
  const stated = statedBooleanMass(node);
  if (stated !== undefined) return stated;
  const positives = csgSourceGeoms(node).filter(isPositive);
  if (positives.length > 0 && positives.every((g) => g.mass !== undefined)) {
    return positives.reduce((m, g) => m + (g.mass ?? 0), 0);
  }
  const density = positives.find((g) => g.density !== undefined)?.density ?? 1000;
  return +(volume * density).toPrecision(8);
}

// Cheap, stable fingerprint of everything the derived geoms depend on. When
// this matches node.csgHash the mesh on the node is already correct.
export function csgHashOf(node: SceneNode): string {
  if (!hasBooleanOps(node)) return '';
  const src = csgSourceGeoms(node);
  if (!src.filter(isPositive).some(emitsSolid)) return '';
  const key = JSON.stringify([
    // 2: the solid is no longer re-origined on its centroid, so a mesh
    // compiled the old way has to be compiled again. 3: a concave boolean is
    // decomposed the way every other mesh body is (decomposeNodeColliders),
    // where it had one V-HACD call of its own. 4: curved primitives take
    // their facet count from their radius (csgFacets), not a flat 32.
    4,
    src.filter(emitsSolid).map(geomCsgKey),
    node.csgFn ?? 'auto',
    collisionModeOf(node),
    node.csgSectors ?? CSG_DEFAULT_SECTORS,
    node.csgHoleAxis ?? 'auto',
    statedBooleanMass(node) ?? null,
    src.filter(isPositive).map(g => [g.rgba, g.mass, g.density, g.friction, g.condim, g.solref, g.solimp]),
    node.edgeRounds ?? null,
    // Collision Detail: without these a change to it rebuilt nothing.
    node.collisionHulls ?? null,
    node.collisionResolution ?? null,
  ]);
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = (h * 0x01000193) >>> 0;
  }
  return `${h.toString(16)}_${key.length}`;
}

export interface CsgResult {
  hash: string;
  scad: string;
  geoms: SceneGeom[];      // derived geoms only — the visual mesh and any colliders
  volume: number;
  hullVolume: number;
  centroid: number[];
  mode: 'decompose' | 'primitives' | 'hull';
  warning?: string;
  /** Cavities the pieces still fill in, as SceneNode.collisionCavities. */
  cavities?: SceneNode['collisionCavities'];
  /** How far the pieces stand proud of the surface, as SceneNode.collisionIntrusion. */
  intrusion?: SceneNode['collisionIntrusion'];
}

const MAX_COMPILE_ATTEMPTS = 3;

/**
 * How much of its hull a rounded body must fill to collide as that hull — the
 * same line an ordinary mesh body is decomposed below (SOLIDITY_DECOMPOSE_BELOW
 * in convexDecomposition.ts). A rounded box is ~0.99; an L-bracket ~0.6, and a
 * plate with a hole ~0.91, and colliding as either's hull would fill it in.
 */
const ROUNDED_HULL_SOLIDITY = 0.92;

/**
 * Evaluates a node's boolean program and builds the derived geoms for it.
 * Throws if the shape cannot be compiled at all.
 */
export async function evaluateNodeCsg(node: SceneNode): Promise<CsgResult | null> {
  const scad = csgProgram(node);
  if (!scad) return null;
  const hash = csgHashOf(node);
  const { compileSCAD } = await import('./openscad');

  // Same retry dance as autoCompileScad: openscad-wasm intermittently returns a
  // valid-but-empty STL, and a clean retry reliably succeeds.
  let compiled: { vertices: number[]; faces: number[]; renderVertices: number[] } | null = null;
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < MAX_COMPILE_ATTEMPTS && !compiled; attempt++) {
    if (attempt > 0) await new Promise(r => setTimeout(r, 100));
    try {
      const result = await compileSCAD(scad);
      if (result.faces.length === 0) {
        lastErr = new Error('Boolean produced an empty mesh — do the shapes actually overlap?');
        continue;
      }
      compiled = result;
    } catch (err) {
      lastErr = err;
    }
  }
  if (!compiled) throw (lastErr instanceof Error ? lastErr : new Error(String(lastErr)));
  // A boolean between surfaces that meet tangentially — a fillet's arc running
  // into a corner's ball — leaves slivers whose corners weld to one point in
  // float32. They have no area and use no edge the rest of the mesh needs, but
  // they make an otherwise closed mesh read as not watertight.
  compiled = { ...compiled, faces: dropCollapsedTriangles(compiled.faces) };

  const src = csgSourceGeoms(node);
  const positives = src.filter(isPositive);
  const template = positives[0] || src[0];
  const baseName = node.name || node.id;
  const rgba = template?.rgba ? [...template.rgba] : [0.3, 0.6, 0.9, 1];

  // renderVertices is the Z-up copy — the space the sizes, positions and hole
  // axis all live in, so all measurement and slicing happens there.
  const zup = compiled.renderVertices;
  // The solid stays in the frame its shapes were authored in. It used to be
  // re-origined on its centroid in X and Y while the body stayed put, so the
  // part moved by that much the moment it had a hole in it: a bracket built
  // flush against a wall was drawn and collided ten millimetres off it, and
  // a hinged part turned about a different point. The offset is reported as
  // zero (see csgFrameOffset), so everything that allowed for it agrees.
  const { volume } = meshVolumeAndCentroid(zup, compiled.faces);
  const centroid = [0, 0, 0];
  // The hull volume is a figure for the panel (and the 'hull' mode's mass).
  // Hulling every vertex of a dense mesh is the slowest thing in this
  // function, so when the mesh is decomposed below the hull is taken from the
  // sector hulls' own vertices instead — the same hull, since every extreme
  // point of the whole is an extreme point of the sector it lies in — and only
  // the undecomposed cases pay for the full point cloud.
  let hullVolume: number | null = null;

  const requested = collisionModeOf(node);
  const totalMass = csgMassOf(node, volume);

  const centeredZup = zup;
  const centeredYup = zupArrayToYup(centeredZup);

  const visual: SceneGeom = {
    name: `${baseName}_csg`,
    type: 'mesh',
    size: [1],
    rgba,
    dynamic: true,
    condim: template?.condim ?? 3,
    ...(template?.friction ? { friction: [...template.friction] } : {}),
    ...(template?.solref ? { solref: [...template.solref] } : {}),
    ...(template?.solimp ? { solimp: [...template.solimp] } : {}),
    vertices: centeredYup,
    faces: compiled.faces,
    renderVertices: centeredZup,
    csgDerived: 'visual',
  };
  // One mesh, one rgba: a body of several colours keeps them as paint.
  if (positives.length > 1) {
    const { csgSourcePaint } = await import('./csgSourceColors');
    const sourcePaint = csgSourcePaint(positives, centeredZup, compiled.faces, rgba);
    if (sourcePaint) visual.paint = sourcePaint;
  }

  const computeHullVolume = async (): Promise<number> => {
    if (zup.length > 3000) {
      try {
        const { analyseMeshOffThread } = await import('./vhacdWorkerClient');
        return (await analyseMeshOffThread(zup, compiled!.faces)).hullVolume;
      } catch {
        // Fall through to inline hull under Node or if worker fails.
      }
    }
    return convexHullOf(chunk3(zup))?.volume ?? 0;
  };

  if (requested === 'hull') {
    hullVolume = await computeHullVolume();
    return {
      hash, scad, volume, hullVolume, centroid, mode: 'hull',
      geoms: [{ ...visual, mass: totalMass }],
    };
  }

  let colliders: SceneGeom[] = [];
  let warning: string | undefined;
  let mode: CsgResult['mode'] = 'primitives';

  if (requested === 'auto' || requested === 'decompose') {
    const holeAxis = detectHoleAxis(node);
    if (holeAxis) {
      const sectors = node.csgSectors ?? CSG_DEFAULT_SECTORS;
      // Slice in the SAME frame the visual mesh uses, so collider positions
      // are body-frame directly.
      const shiftedOrigin = [
        holeAxis.origin[0] - centroid[0],
        holeAxis.origin[1] - centroid[1],
        holeAxis.origin[2],
      ];
      const hulls = decomposeAroundAxis(centeredZup, compiled.faces, shiftedOrigin, holeAxis.axis, sectors);
      // A sliver here is not a cosmetic problem: qhull aborts on it inside
      // MuJoCo and takes the whole wasm heap down with it. See colliderSoundness.
      const usable = usableColliderHulls(hulls);
      const dropped = hulls.length - usable.length;
      const totalHullVol = usable.reduce((s, h) => s + h.volume, 0);
      if (usable.length >= 3 && totalHullVol > 0) {
        mode = 'decompose';
        hullVolume = convexHullOf(chunk3(usable.flatMap(h => h.verts)))?.volume ?? totalHullVol;
        if (dropped > 0) {
          warning = `Dropped ${dropped} degenerate collider${dropped === 1 ? '' : 's'} from the decomposition; the remaining ${usable.length} carry the full mass.`;
        }
        // Mass is shared by hull volume over the SURVIVORS, so the body weighs
        // exactly what it did before anything was dropped.
        colliders = hullsToColliderGeoms(usable, baseName, colliderTemplateOf(template, rgba), totalMass);
      } else if (dropped > 0) {
        // Every sector (or all but a couple) was a sliver. Emitting nothing
        // would leave the body with no collision at all, so collide as the
        // whole part's convex hull instead — MuJoCo hulls a mesh collider
        // anyway, so handing it the visual mesh IS the convex hull of the part.
        return {
          hash, scad, volume, hullVolume: await computeHullVolume(), centroid, mode: 'hull',
          warning: `${dropped} of ${hulls.length} decomposition sectors were degenerate (too thin for MuJoCo to hull safely), leaving too few to collide with — colliding as the convex hull of the whole part instead.`,
          geoms: [{ ...visual, mass: totalMass }],
        };
      } else {
        warning = 'Sector decomposition degenerated — colliding as the source primitives instead.';
      }
    }
  }

  // A body whose solid is not what its primitives are would otherwise collide
  // as them: rounded edges as the square box, corners and all; a notch, a
  // pocket or a cut with no long axis to slice round as solid material; a
  // mesh unioned on as whatever its hull is. Only a plain union of primitives
  // collides truly as them. So a solid near enough convex collides as itself
  // (MuJoCo hulls it anyway), and anything else is broken into convex pieces
  // the way any other mesh body is (utils/convexDecomposition.ts), rather than
  // hulled, which would fill the hole. How it was made used to decide this: a
  // part built with declarative cuts was decomposed, the same part cut step
  // by step collided as its uncut primitives.
  const solidIsNotItsPrimitives = hasEdgeRounds(node)
    || src.some((g) => g.csg && g.csg !== 'union')
    || positives.some((g) => g.type === 'mesh');
  const forced = requested === 'decompose';
  if (mode === 'primitives' && (forced || (requested === 'auto' && solidIsNotItsPrimitives))) {
    const hull = await computeHullVolume();
    hullVolume = hull;
    if (!forced && hull > 0 && volume / hull >= ROUNDED_HULL_SOLIDITY) {
      return { hash, scad, volume, hullVolume: hull, centroid, mode: 'hull', geoms: [{ ...visual, mass: totalMass }] };
    }
    // The same decomposition as any other mesh body: exact cuts along flat
    // inside corners, chunked V-HACD, pieces pulled in to the surface, the
    // body's Collision Detail. One V-HACD call of its own here used to leave
    // pieces standing millimetres proud into a sliding lid's groove.
    try {
      const pieces = await decomposeCompiledSolid(node, visual, totalMass);
      if (pieces && pieces.geoms.length >= 2) {
        return {
          hash, scad, volume, hullVolume: hull, centroid, mode: 'decompose',
          geoms: [{ ...visual, role: 'visual', mass: 0 }, ...pieces.geoms],
          ...(pieces.warning ? { warning: pieces.warning } : {}),
          ...(pieces.cavities?.length ? { cavities: pieces.cavities } : {}),
          ...(pieces.intrusion ? { intrusion: pieces.intrusion } : {}),
        };
      }
      if (pieces?.warning) warning = pieces.warning;
    } catch {
      // Timed out or no worker: fall through and collide as the primitives.
    }
    if (forced && !warning) warning = 'This shape could not be broken into convex pieces — colliding as the source primitives instead.';
  }

  if (mode === 'decompose') {
    // Colliders carry the mass; the visual shell must not double-count it.
    return { hash, scad, volume, hullVolume: hullVolume ?? 0, centroid, mode, warning, geoms: [{ ...visual, role: 'visual', mass: 0 }, ...colliders] };
  }
  if (hullVolume === null) hullVolume = await computeHullVolume();

  // 'primitives': the authored positives stay as the colliders (mjcf.ts keeps
  // them and drops the negatives), and the boolean mesh is visual only.
  return {
    hash, scad, volume, hullVolume, centroid, mode: 'primitives', warning,
    geoms: [{ ...visual, role: 'visual', mass: 0 }],
  };
}

/**
 * A compiled boolean's convex pieces, from the decomposition every other mesh
 * body gets (convexDecomposition.ts decomposeNodeColliders), run on a stand-in
 * body whose one mesh is the compiled solid. Pieces carry `mass` between them.
 */
async function decomposeCompiledSolid(node: SceneNode, visual: SceneGeom, mass: number) {
  const { decomposeNodeColliders } = await import('./convexDecomposition');
  const { csgDerived: _derived, ...mesh } = visual;
  void _derived;
  const standIn: SceneNode = {
    ...node, csgEnabled: false, scad: undefined, collisionMass: mass, geoms: [mesh],
  };
  const result = await decomposeNodeColliders(standIn);
  if (!result) return null;
  return {
    ...result,
    // Named as before, with nothing to say which mesh they stand for: a
    // boolean body's colliders stand for its compiled solid (resolveCsgGeoms).
    geoms: result.geoms.map(({ colliderOf: _of, ...g }) => { void _of; return { ...g, csgDerived: 'collider' as const }; }),
  };
}

// Lives in meshTidy.ts with the rest of the clean-up a compiled mesh gets.
export { dropCollapsedTriangles };

function chunk3(flat: number[]): number[][] {
  const out: number[][] = [];
  for (let i = 0; i < flat.length; i += 3) out.push([flat[i], flat[i + 1], flat[i + 2]]);
  return out;
}

function translateFlat(flat: number[], d: number[]): number[] {
  const out = new Array<number>(flat.length);
  for (let i = 0; i < flat.length; i += 3) {
    out[i] = +(flat[i] + d[0]).toFixed(6);
    out[i + 1] = +(flat[i + 1] + d[1]).toFixed(6);
    out[i + 2] = +(flat[i + 2] + d[2]).toFixed(6);
  }
  return out;
}

function zupArrayToYup(zup: number[]): number[] {
  const out: number[] = [];
  for (let i = 0; i < zup.length; i += 3) {
    const [x, y, z] = zupToYup([zup[i], zup[i + 1], zup[i + 2]]);
    out.push(x, y, z);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Resolution — shared by the MJCF builder and the renderer
// ---------------------------------------------------------------------------

/**
 * Which of a CSG node's geoms the given consumer should see.
 *
 *   'physics' — negatives never; source positives only when they're the
 *               colliders (mode 'primitives', or the mesh isn't compiled yet);
 *               derived geoms always.
 *   'render'  — the boolean mesh once it exists, else the source positives so
 *               an uncompiled body still shows something. Negatives are never
 *               in this list: they're drawn separately as ghosts, only in the
 *               editor, only for the selected body.
 *
 * A non-CSG node is returned untouched, so every existing scene is unaffected.
 */
/**
 * A mesh geom that collides as a solid: what a body's decomposition is built
 * from (solidMeshGeoms in convexDecomposition.ts), and so what its colliders
 * stand in for. Lives here rather than there so resolveCsgGeoms can ask without
 * the two modules importing each other.
 *
 * A geom with contype and conaffinity both 0 collides with nothing — a
 * decorative sleeve, a rim kept off the frame it turns in. Decomposing one
 * would turn it into pieces that collide with everything.
 */
export function isCollidingMeshGeom(g: SceneGeom): boolean {
  return g.type === 'mesh' &&
    g.csg !== 'difference' &&
    !g.csgDerived &&
    g.role !== 'visual' &&
    !(g.contype === 0 && g.conaffinity === 0) &&
    !!g.faces?.length &&
    !!(g.renderVertices?.length || g.vertices?.length);
}

/**
 * What becomes of an authored geom once its body collides as convex pieces.
 *
 * A primitive is already convex and goes on colliding as itself — only the mesh
 * is replaced, and it stays in the model, out of contact, as what the body is
 * WEIGHED by. The pieces overlap, and stand proud of the surface or short of
 * it, so a body weighed by them puts its centre of mass wherever they happen
 * to lean: a symmetric cup's came out 0.9 mm off its axis, a paraboloid bowl's
 * 0.25 mm. The mesh itself, integrated exactly (inertia="exact" in mjcf.ts),
 * is the true solid. So it carries the mass its pieces were given, and they
 * carry none.
 *
 * Only a mesh MuJoCo can integrate exactly earns that (meshWeighsExactly);
 * any other keeps the old way round, its pieces carrying the mass and the mesh
 * dropped (dynamic) or kept massless (static) — a STATIC mesh is drawn from
 * data.geom_xpos via its geom id, and dropped it would jump to the origin.
 * `keepDrawn` keeps a dynamic one massless too: cloth collides with the drawn
 * meshes, read from the model by name, and a dropped one let a garment fall
 * through its decomposed form.
 */
function demoteDecomposedGeom(g: SceneGeom, pieces: SceneGeom[], keepDrawn = false): SceneGeom[] {
  if (g.type !== 'mesh') return [g];
  if (pieces.length > 0 && meshWeighsExactly(g)) {
    const mass = +pieces.reduce((m, c) => m + (c.mass ?? 0), 0).toFixed(8);
    if (mass > 0) return [{ ...g, role: 'visual' as const, mass, density: undefined }];
  }
  return g.dynamic && !keepDrawn ? [] : [{ ...g, role: 'visual' as const, mass: 0 }];
}

const exactlyWeighable = new WeakMap<object, boolean>();

/**
 * Whether MuJoCo can weigh a mesh by its own volume: closed, wound outward
 * and with a positive-definite inertia — the test mjcf.ts applies before it
 * asks for inertia="exact", so the two agree. Remembered per face array.
 */
export function meshWeighsExactly(g: SceneGeom): boolean {
  const verts = g.renderVertices || g.vertices;
  const faces = g.faces;
  if (!verts?.length || !faces?.length) return false;
  const known = exactlyWeighable.get(faces);
  if (known !== undefined) return known;
  const integrity = analyzeMesh(verts, faces);
  const ok = !!integrity && integrity.closed && integrity.consistentlyWound && integrity.volume > 0
    && checkMeshInertia(verts, faces).ok;
  exactlyWeighable.set(faces, ok);
  return ok;
}

/**
 * `keepDrawn` (physics only): a decomposed body's drawn meshes stay in the
 * model, massless and out of contact, rather than being dropped — for scenes
 * with cloth, which collides with what is drawn (utils/cloth/clothWorld).
 */
export function resolveCsgGeoms(node: SceneNode, target: 'physics' | 'render', opts: { keepDrawn?: boolean } = {}): SceneGeom[] {
  const geoms = node.geoms || [];
  // A negative is a hole. It is never a solid — not drawn, not simulated — and
  // that holds whether or not csgEnabled is set. Enforcing it here rather than
  // relying on the flag means a scene that marks a geom 'difference' without the
  // flag (hand-authored JSON, an older save, an agent that forgot it) shows an
  // un-subtracted solid at worst, never a solid lump where the hole should be.
  const solid = geoms.filter(g => g.csg !== 'difference');
  // role is meaningful with or without CSG: a collision-only geom is never
  // drawn, and a visual-only one is still emitted (mjcf.ts zeroes its contact).
  if (!node.csgEnabled) {
    // MuJoCo <hfield> geoms carry zero mass/inertia and are only valid on static
    // bodies. If a static relief just gained a joint (e.g. switched to Free in
    // the inspector) before async collider recomputation finishes, drop any
    // stale hfield collider immediately so the source mesh supplies mass and
    // MuJoCo never errors with "mass and inertia ... larger than mjMINVAL".
    const hasJoints = (node.joints?.length ?? 0) > 0;
    const colliders = solid.filter(g => g.csgDerived === 'collider' && !(target === 'physics' && hasJoints && g.type === 'hfield'));
    if (colliders.length === 0) {
      return target === 'render'
        ? solid.filter(g => g.role !== 'collision')
        : solid.filter(g => !(hasJoints && g.csgDerived === 'collider' && g.type === 'hfield'));
    }
    // A decomposed body: the convex pieces collide, the mesh they came from is
    // only drawn. Colliders already carry role 'collision', so the render filter
    // below drops them without being told about decomposition at all.
    if (target === 'render') return solid.filter(g => g.role !== 'collision');
    // Only a mesh the pieces stand in for is demoted. Every other geom of the
    // body — a primitive, a mesh that was convex enough to keep, a decorative
    // one that collides with nothing — still collides and weighs what it did:
    // a carousel's canopy vanished from the physics, mass and all, because the
    // platform under it had been decomposed.
    const legacy = colliders.some(c => c.colliderOf === undefined);
    const represented = new Set(colliders.map(c => c.colliderOf));
    // A visual-only mesh is massless beside them and collides with nothing, so
    // it goes the same way as before.
    const demoted = (g: SceneGeom) => (g.type === 'mesh' && g.role === 'visual') ||
      (isCollidingMeshGeom(g) && (legacy || represented.has(g.name)));
    const authored = solid.filter(g => g.csgDerived !== 'collider');
    // Pieces named for their mesh hand it their mass; older pieces, which
    // stand for every colliding mesh at once, keep theirs.
    const weighed = new Set<string>();
    const kept = authored.flatMap(g => {
      if (!demoted(g)) return [g];
      const pieces = legacy ? [] : colliders.filter(c => c.colliderOf === g.name);
      const out = demoteDecomposedGeom(g, pieces, opts.keepDrawn);
      if (out.some(o => (o.mass ?? 0) > 0)) weighed.add(g.name);
      return out;
    });
    return [...kept, ...colliders.map(c => (c.colliderOf !== undefined && weighed.has(c.colliderOf) ? { ...c, mass: 0 } : c))];
  }

  const derived = geoms.filter(g => !!g.csgDerived);
  const source = geoms.filter(g => !g.csgDerived);
  const hasMesh = derived.some(g => g.csgDerived === 'visual');
  const collidingWithPrimitives = !hasMesh || derived.every(g => g.csgDerived === 'visual' && g.role === 'visual');

  const visualSource = source.filter(g => g.role === 'visual');
  if (target === 'render') {
    if (hasMesh) return [...derived.filter(g => g.csgDerived === 'visual'), ...visualSource];
    return [...source.filter(isPositive), ...visualSource];
  }

  const out: SceneGeom[] = [];
  if (collidingWithPrimitives) {
    // Moved into the compiled frame with everything else. The boolean mesh is
    // re-origined on its centroid (csgFrameOffset), and so are hull and
    // decomposed colliders; primitives left where they were authored collided
    // up to a centimetre from the body that was drawn, and from the hardware
    // seated in it.
    const [ox, oy] = hasMesh ? csgFrameOffset(node) : [0, 0];
    const shifted = (g: SceneGeom): SceneGeom => (ox || oy
      ? {
        ...g,
        ...(g.fromto
          ? { fromto: [g.fromto[0] - ox, g.fromto[1] - oy, g.fromto[2], g.fromto[3] - ox, g.fromto[4] - oy, g.fromto[5]] }
          : { pos: [(g.pos?.[0] ?? 0) - ox, (g.pos?.[1] ?? 0) - oy, g.pos?.[2] ?? 0] }),
      }
      : g);
    const positives = source.filter(isPositive).map(shifted);
    // With an explicit total mass, split it across the primitive colliders by
    // volume — their union overlaps, so simply giving each the total (or keeping
    // whatever they were authored with) would make the body heavier than the
    // solid it represents.
    const vols = positives.map(primitiveVolume);
    const totalVol = vols.reduce((s, v) => s + v, 0);
    const stated = statedBooleanMass(node);
    out.push(...positives.map((g, i) => ({
      ...g,
      role: 'collision' as const,
      ...(stated !== undefined && totalVol > 0
        ? { mass: +(stated * (vols[i] / totalVol)).toFixed(8) }
        : {}),
    })));
  }
  // The boolean's visual mesh is left OUT of the physics model when the body
  // collides as something else. MuJoCo would still parse it — a threaded hole
  // is a hundred thousand triangles, three megabytes of XML — and compute
  // inertia for a geom that has contact zeroed and no mass: over a second of
  // every rebuild, for nothing. The renderer draws that mesh from the scene
  // graph and never asks the model for it (see the mesh path in SceneLayer).
  // In 'hull' mode the mesh IS the collider, carries the mass and has no
  // role, so it stays.
  out.push(...derived.filter(g => !(g.csgDerived === 'visual' && g.role === 'visual' && !opts.keepDrawn)), ...visualSource);
  return out;
}

/**
 * Axis-aligned bounds of a body's POSITIVE source geoms, in body-local Z-up.
 *
 * Used to clip the drawn outline of a negative shape. A negative has to extend
 * beyond the solid it cuts — a flush cut leaves coincident faces, which is how
 * you get non-manifold CSG output — but drawing it at full length is misleading:
 * a cylinder punched through a thin disc renders as a tall tube floating in
 * space, with only a sliver of it doing anything.
 *
 * Returns null if there is nothing positive to bound.
 */
export function geomBounds(g: SceneGeom): { min: number[]; max: number[] } | null {
  const s = g.size || [];
  const r = s[0] ?? 0.1;
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];

  if (g.type === 'mesh') {
    // Mesh vertices are already in the body frame; only an explicit pos shifts them.
    const v = g.renderVertices ?? yupToZup(g.vertices);
    if (!v || v.length === 0) return null;
    const off = g.pos || [0, 0, 0];
    for (let i = 0; i < v.length; i += 3) {
      for (let a = 0; a < 3; a++) {
        const c = v[i + a] + (off[a] || 0);
        if (c < min[a]) min[a] = c;
        if (c > max[a]) max[a] = c;
      }
    }
    return { min, max };
  }

  let half: number[];
  switch (g.type) {
    case 'sphere': half = [r, r, r]; break;
    case 'box':
    case 'ellipsoid': half = [r, s[1] ?? r, s[2] ?? r]; break;
    case 'cylinder': half = [r, r, s[1] ?? r]; break;
    case 'capsule': half = [r, r, (s[1] ?? r) + r]; break;
    default: return null; // a plane has no bounds worth taking
  }
  // Transform the local box's corners, so a rotated geom bounds correctly.
  const m = geomMatrix(g);
  if (g.fromto && g.fromto.length >= 6 && (g.type === 'cylinder' || g.type === 'capsule')) {
    const f = fromtoFrame(g.fromto);
    half = [r, r, f.halfLen + (g.type === 'capsule' ? r : 0)];
    m.copy(f.matrix);
  }
  for (const sx of [-1, 1]) for (const sy of [-1, 1]) for (const sz of [-1, 1]) {
    const p = new THREE.Vector3(sx * half[0], sy * half[1], sz * half[2]).applyMatrix4(m);
    const c = [p.x, p.y, p.z];
    for (let a = 0; a < 3; a++) {
      if (c[a] < min[a]) min[a] = c[a];
      if (c[a] > max[a]) max[a] = c[a];
    }
  }
  return { min, max };
}

/**
 * How far the compiled body frame is shifted from the source primitives' frame.
 *
 * Zero for anything compiled now: evaluateNodeCsg used to re-origin a compiled
 * solid on its centre of mass in X and Y, and no longer does. A scene saved
 * that way keeps its stored offset until it recompiles (its hash is stale),
 * which is why everything below still allows for one.
 * Anything drawn in the source frame (ghost outlines, bounds) has to apply the
 * same partial shift; subtracting the full centroid drops it by the solid's
 * height, which is invisible for a shape modelled about the origin and glaring
 * for one modelled from the ground up.
 */
export function csgFrameOffset(node: SceneNode): number[] {
  const c = node.csgCentroid || [0, 0, 0];
  return [c[0] || 0, c[1] || 0, 0];
}

/**
 * Bounds of a body's positive source geoms, in the frame those geoms are
 * AUTHORED in — before the compiled solid is re-origined on its centre of mass.
 *
 * This is the frame a negative's `pos` is written in, so it is the one a cut is
 * worked out in. `positiveBounds` below is the same box moved into the compiled
 * frame, which is what anything drawn alongside the compiled mesh wants.
 */
export function sourcePositiveBounds(node: SceneNode): { min: number[]; max: number[] } | null {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  let any = false;
  for (const g of csgSourceGeoms(node)) {
    if (!isPositive(g)) continue;
    const b = geomBounds(g);
    if (!b) continue;
    for (let a = 0; a < 3; a++) {
      if (b.min[a] < min[a]) min[a] = b.min[a];
      if (b.max[a] > max[a]) max[a] = b.max[a];
    }
    any = true;
  }
  return any ? { min, max } : null;
}

export function positiveBounds(node: SceneNode): { min: number[]; max: number[] } | null {
  const source = sourcePositiveBounds(node);
  if (!source) return null;
  const csgOff = csgFrameOffset(node);
  return {
    min: source.min.map((v, a) => v - (csgOff[a] || 0)),
    max: source.max.map((v, a) => v - (csgOff[a] || 0)),
  };
}

/**
 * Clips a flat list of line SEGMENTS (x0,y0,z0, x1,y1,z1, ... two points per
 * segment) against an axis-aligned box, dropping the parts outside it. Standard
 * slab method; segments entirely outside vanish, straddling ones are shortened.
 *
 * The box is an over-approximation of the solid, so a little outline can still
 * fall outside a curved surface near the box's corners. For the ordinary case —
 * a negative narrower than its host, punched straight through — the overshoot is
 * purely along the hole axis and this clips it exactly.
 */
export function clipSegmentsToBox(
  segments: ArrayLike<number>,
  min: number[],
  max: number[],
  padding = 0
): number[] {
  const out: number[] = [];
  const lo = [min[0] - padding, min[1] - padding, min[2] - padding];
  const hi = [max[0] + padding, max[1] + padding, max[2] + padding];

  for (let i = 0; i + 5 < segments.length; i += 6) {
    const p = [segments[i], segments[i + 1], segments[i + 2]];
    const q = [segments[i + 3], segments[i + 4], segments[i + 5]];
    const d = [q[0] - p[0], q[1] - p[1], q[2] - p[2]];
    let t0 = 0, t1 = 1, keep = true;

    for (let a = 0; a < 3 && keep; a++) {
      if (Math.abs(d[a]) < 1e-12) {
        // Parallel to this slab: in or out wholesale.
        if (p[a] < lo[a] || p[a] > hi[a]) keep = false;
        continue;
      }
      let tA = (lo[a] - p[a]) / d[a];
      let tB = (hi[a] - p[a]) / d[a];
      if (tA > tB) { const tmp = tA; tA = tB; tB = tmp; }
      if (tA > t0) t0 = tA;
      if (tB < t1) t1 = tB;
      if (t0 > t1) keep = false;
    }
    if (!keep || t1 - t0 < 1e-9) continue;

    out.push(
      p[0] + d[0] * t0, p[1] + d[1] * t0, p[2] + d[2] * t0,
      p[0] + d[0] * t1, p[1] + d[1] * t1, p[2] + d[2] * t1,
    );
  }
  return out;
}

/** Analytic volume of a primitive geom, for splitting mass across colliders. */
export function primitiveVolume(g: SceneGeom): number {
  const s = g.size || [];
  const r = s[0] ?? 0.1;
  switch (g.type) {
    case 'sphere': return (4 / 3) * Math.PI * r ** 3;
    case 'box': return 8 * r * (s[1] ?? r) * (s[2] ?? r);
    case 'ellipsoid': return (4 / 3) * Math.PI * r * (s[1] ?? r) * (s[2] ?? r);
    case 'cylinder': {
      const hl = g.fromto && g.fromto.length >= 6 ? fromtoFrame(g.fromto).halfLen : (s[1] ?? r);
      return Math.PI * r * r * 2 * hl;
    }
    case 'capsule': {
      const hl = g.fromto && g.fromto.length >= 6 ? fromtoFrame(g.fromto).halfLen : (s[1] ?? r);
      return Math.PI * r * r * 2 * hl + (4 / 3) * Math.PI * r ** 3;
    }
    case 'mesh': {
      if (!g.faces) return 0;
      const v = g.renderVertices ?? g.vertices;
      return v ? meshVolumeAndCentroid(v, g.faces).volume : 0;
    }
    default: return 0;
  }
}

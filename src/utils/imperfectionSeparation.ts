// ---------------------------------------------------------------------------
// Non-penetration geometry helper for Badly-Madeness — pure, store-free.
//
// Solids cannot pass through each other. After Build Imperfection jitters
// panel sizes, positions, and angles, this module uses exact 3D Separating
// Axis Theorem (SAT) on convex body shapes (exact vertices & face normals for
// primitives and small meshes like birdhouse gables/roofs, tight AABB/OBB for
// dense meshes) to separate any newly intersecting pairs along their Minimum
// Translation Vector (MTV) and keep every body above the floor plane (z >= 0).
// ---------------------------------------------------------------------------

import type { SceneGeom, SceneNode } from '../types/scene';
import { nodeLocalQuat, quatMultiply, quatRotateVec, quatRotateVecInv, type QuatWXYZ } from './sceneTree';

type V3 = [number, number, number];

interface LocalConvex {
  verts: V3[];
  normals: V3[];
  edges: V3[];
  centroid: V3;
}

interface WorldBodyShape {
  node: SceneNode;
  parentId: string | null;
  parentShape: WorldBodyShape | null;
  children: WorldBodyShape[];
  movable: boolean;
  parentPos: V3;
  parentQuat: QuatWXYZ;
  worldPos: V3;
  worldQuat: QuatWXYZ;
  local: LocalConvex;
  worldVerts: V3[];
  worldNormals: V3[];
  worldEdges: V3[];
  aabbMin: V3;
  aabbMax: V3;
}

const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a: V3, b: V3): V3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];

function unit(v: V3): V3 | null {
  const l = Math.hypot(v[0], v[1], v[2]);
  if (l < 1e-8) return null;
  return [v[0] / l, v[1] / l, v[2] / l];
}

function addUniqueDir(list: V3[], dir: V3 | null, maxCount: number) {
  if (!dir || list.length >= maxCount) return;
  for (const existing of list) {
    if (Math.abs(dot(existing, dir)) > 0.999) return;
  }
  list.push(dir);
}

function boxCorners(hx: number, hy: number, hz: number): V3[] {
  return [
    [-hx, -hy, -hz], [hx, -hy, -hz], [-hx, hy, -hz], [hx, hy, -hz],
    [-hx, -hy, hz], [hx, -hy, hz], [-hx, hy, hz], [hx, hy, hz],
  ];
}

/** Extract local-frame convex shapes — ONE per solid geom — so concave multi-geom bodies (cabinets, brackets, frames) test exact cavities instead of one giant convex hull. */
export function buildLocalGeomConvexes(node: SceneNode): LocalConvex[] {
  const out: LocalConvex[] = [];

  for (const g of node.geoms || []) {
    if (g.role === 'visual' || g.csg === 'difference' || g.contactClass || g.type === 'plane') continue;
    const verts: V3[] = [];
    const normals: V3[] = [];
    const edges: V3[] = [];
    const gPos: V3 = [g.pos?.[0] ?? 0, g.pos?.[1] ?? 0, g.pos?.[2] ?? 0];
    const gQuat = nodeLocalQuat({ quat: g.quat, euler: g.euler, geoms: [] } as unknown as SceneNode);
    const toBody = (p: V3): V3 => {
      const r = quatRotateVec(gQuat, p);
      return [gPos[0] + r[0], gPos[1] + r[1], gPos[2] + r[2]];
    };
    const dirToBody = (d: V3): V3 => {
      const r = quatRotateVec(gQuat, d);
      return [r[0], r[1], r[2]];
    };

    if (g.type === 'mesh') {
      const useRender = !!(g.renderVertices && g.renderVertices.length >= 9);
      const raw = useRender ? g.renderVertices! : g.vertices;
      if (!raw || raw.length < 9) continue;
      const nVerts = Math.floor(raw.length / 3);

      const getV = (idx: number): V3 => {
        const i = idx * 3;
        const p: V3 = useRender ? [raw[i], raw[i + 1], raw[i + 2]] : [raw[i], -raw[i + 2], raw[i + 1]];
        return toBody(p);
      };

      if (nVerts <= 64 && g.faces && g.faces.length >= 3) {
        const meshVerts: V3[] = [];
        for (let i = 0; i < nVerts; i++) {
          const v = getV(i);
          if (!meshVerts.some((u) => Math.hypot(u[0] - v[0], u[1] - v[1], u[2] - v[2]) < 1e-6)) {
            meshVerts.push(v);
          }
        }
        verts.push(...meshVerts);

        const f = g.faces;
        for (let i = 0; i + 2 < f.length; i += 3) {
          const a = getV(f[i]), b = getV(f[i + 1]), c = getV(f[i + 2]);
          const e1 = sub(b, a), e2 = sub(c, a), e3 = sub(c, b);
          addUniqueDir(normals, unit(cross(e1, e2)), 16);
          addUniqueDir(edges, unit(e1), 12);
          addUniqueDir(edges, unit(e2), 12);
          addUniqueDir(edges, unit(e3), 12);
        }
      } else {
        let minX = Infinity, minY = Infinity, minZ = Infinity;
        let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
        for (let i = 0; i < nVerts; i++) {
          const v = getV(i);
          if (v[0] < minX) minX = v[0]; if (v[0] > maxX) maxX = v[0];
          if (v[1] < minY) minY = v[1]; if (v[1] > maxY) maxY = v[1];
          if (v[2] < minZ) minZ = v[2]; if (v[2] > maxZ) maxZ = v[2];
        }
        const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2, cz = (minZ + maxZ) / 2;
        const hx = Math.max(1e-4, (maxX - minX) / 2);
        const hy = Math.max(1e-4, (maxY - minY) / 2);
        const hz = Math.max(1e-4, (maxZ - minZ) / 2);
        for (const c of boxCorners(hx, hy, hz)) verts.push([cx + c[0], cy + c[1], cz + c[2]]);
        addUniqueDir(normals, [1, 0, 0], 16);
        addUniqueDir(normals, [0, 1, 0], 16);
        addUniqueDir(normals, [0, 0, 1], 16);
        addUniqueDir(edges, [1, 0, 0], 12);
        addUniqueDir(edges, [0, 1, 0], 12);
        addUniqueDir(edges, [0, 0, 1], 12);
      }
    } else if (g.fromto && g.fromto.length === 6) {
      const a0: V3 = [g.fromto[0], g.fromto[1], g.fromto[2]];
      const b0: V3 = [g.fromto[3], g.fromto[4], g.fromto[5]];
      const r = g.size?.[0] ?? 0.005;
      const ax = unit(sub(b0, a0)) ?? [0, 0, 1];
      const capExt = g.type === 'capsule' ? r : 0;
      const a: V3 = [a0[0] - ax[0] * capExt, a0[1] - ax[1] * capExt, a0[2] - ax[2] * capExt];
      const b: V3 = [b0[0] + ax[0] * capExt, b0[1] + ax[1] * capExt, b0[2] + ax[2] * capExt];
      const ref: V3 = Math.abs(ax[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
      const u = unit(cross(ax, ref))!;
      const v = unit(cross(ax, u))!;
      for (const end of [a, b]) {
        for (const su of [-r, r]) {
          for (const sv of [-r, r]) {
            verts.push([
              end[0] + u[0] * su + v[0] * sv,
              end[1] + u[1] * su + v[1] * sv,
              end[2] + u[2] * su + v[2] * sv,
            ]);
          }
        }
      }
      addUniqueDir(normals, ax, 16);
      addUniqueDir(normals, u, 16);
      addUniqueDir(normals, v, 16);
      addUniqueDir(edges, ax, 12);
      addUniqueDir(edges, u, 12);
      addUniqueDir(edges, v, 12);
    } else {
      const s = g.size || [];
      let hx = 0.01, hy = 0.01, hz = 0.01;
      if (g.type === 'box' || g.type === 'ellipsoid') {
        hx = s[0] ?? 0.01; hy = s[1] ?? hx; hz = s[2] ?? hx;
      } else if (g.type === 'sphere') {
        hx = hy = hz = s[0] ?? 0.01;
      } else if (g.type === 'cylinder' || g.type === 'capsule') {
        hx = hy = s[0] ?? 0.01;
        hz = (s[1] ?? hx) + (g.type === 'capsule' ? hx : 0);
      }
      for (const c of boxCorners(hx, hy, hz)) verts.push(toBody(c));
      for (const d of [[1, 0, 0], [0, 1, 0], [0, 0, 1]] as V3[]) {
        const bd = dirToBody(d);
        addUniqueDir(normals, bd, 16);
        addUniqueDir(edges, bd, 12);
      }
    }

    if (verts.length > 0) {
      let cx = 0, cy = 0, cz = 0;
      for (const v of verts) { cx += v[0]; cy += v[1]; cz += v[2]; }
      out.push({ verts, normals, edges, centroid: [cx / verts.length, cy / verts.length, cz / verts.length] });
    }
  }
  return out;
}

/** Combined local convex shape for a node (used for AABB/centroid queries). */
export function buildLocalConvex(node: SceneNode): LocalConvex | null {
  const parts = buildLocalGeomConvexes(node);
  if (parts.length === 0) return null;
  if (parts.length === 1) return parts[0];
  const verts: V3[] = [];
  const normals: V3[] = [];
  const edges: V3[] = [];
  for (const p of parts) {
    verts.push(...p.verts);
    for (const n of p.normals) addUniqueDir(normals, n, 16);
    for (const e of p.edges) addUniqueDir(edges, e, 12);
  }
  let cx = 0, cy = 0, cz = 0;
  for (const v of verts) { cx += v[0]; cy += v[1]; cz += v[2]; }
  return { verts, normals, edges, centroid: [cx / verts.length, cy / verts.length, cz / verts.length] };
}

/** Local geometric centroid of a body's solid geoms (for pivoting rotations in place). */
export function bodyLocalCentroid(node: SceneNode): V3 {
  const c = buildLocalConvex(node);
  return c ? c.centroid : [0, 0, 0];
}

function updateWorldShape(s: WorldBodyShape) {
  if (s.parentShape) {
    s.parentPos = s.parentShape.worldPos;
    s.parentQuat = s.parentShape.worldQuat;
  }
  const localPos = s.node.pos || [0, 0, 0];
  const off = quatRotateVec(s.parentQuat, localPos);
  const wx = s.parentPos[0] + off[0], wy = s.parentPos[1] + off[1], wz = s.parentPos[2] + off[2];
  const wq = quatMultiply(s.parentQuat, nodeLocalQuat(s.node));
  s.worldPos = [wx, wy, wz];
  s.worldQuat = wq;

  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  s.worldVerts = s.local.verts.map((v) => {
    const r = quatRotateVec(wq, v);
    const p: V3 = [wx + r[0], wy + r[1], wz + r[2]];
    if (p[0] < minX) minX = p[0]; if (p[0] > maxX) maxX = p[0];
    if (p[1] < minY) minY = p[1]; if (p[1] > maxY) maxY = p[1];
    if (p[2] < minZ) minZ = p[2]; if (p[2] > maxZ) maxZ = p[2];
    return p;
  });
  s.worldNormals = s.local.normals.map((n) => {
    const r = quatRotateVec(wq, n);
    return [r[0], r[1], r[2]];
  });
  s.worldEdges = s.local.edges.map((e) => {
    const r = quatRotateVec(wq, e);
    return [r[0], r[1], r[2]];
  });
  s.aabbMin = [minX, minY, minZ];
  s.aabbMax = [maxX, maxY, maxZ];
  for (const child of s.children) updateWorldShape(child);
}

function aabbsOverlap(a: WorldBodyShape, b: WorldBodyShape, pad = 0): boolean {
  return (
    a.aabbMin[0] < b.aabbMax[0] + pad && a.aabbMax[0] + pad > b.aabbMin[0] &&
    a.aabbMin[1] < b.aabbMax[1] + pad && a.aabbMax[1] + pad > b.aabbMin[1] &&
    a.aabbMin[2] < b.aabbMax[2] + pad && a.aabbMax[2] + pad > b.aabbMin[2]
  );
}

function projectVerts(verts: V3[], axis: V3): [number, number] {
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < verts.length; i++) {
    const d = dot(verts[i], axis);
    if (d < lo) lo = d;
    if (d > hi) hi = d;
  }
  return [lo, hi];
}

/**
 * Exact 3D SAT overlap test between two convex world shapes.
 * Returns `{ depth, axis }` with `axis` pointing from A toward B, or `null` if separated.
 */
function satOverlap(a: WorldBodyShape, b: WorldBodyShape): { depth: number; axis: V3 } | null {
  if (!aabbsOverlap(a, b, 0)) return null;

  let minOverlap = Infinity;
  let bestAxis: V3 | null = null;

  const testAxis = (raw: V3 | null): boolean => {
    if (!raw) return true;
    const [a0, a1] = projectVerts(a.worldVerts, raw);
    const [b0, b1] = projectVerts(b.worldVerts, raw);
    const overlap = Math.min(a1, b1) - Math.max(a0, b0);
    if (overlap <= 1e-6) return false;
    if (overlap < minOverlap) {
      minOverlap = overlap;
      // Orient axis from A's center toward B's center
      const ca = (a0 + a1) * 0.5;
      const cb = (b0 + b1) * 0.5;
      bestAxis = cb >= ca ? raw : [-raw[0], -raw[1], -raw[2]];
    }
    return true;
  };

  for (const n of a.worldNormals) if (!testAxis(n)) return null;
  for (const n of b.worldNormals) if (!testAxis(n)) return null;
  for (const ea of a.worldEdges) {
    for (const eb of b.worldEdges) {
      const c = unit(cross(ea, eb));
      if (c && !testAxis(c)) return null;
    }
  }

  if (!bestAxis || !Number.isFinite(minOverlap)) return null;
  return { depth: minOverlap, axis: bestAxis };
}

function collectWorldShapes(nodes: SceneNode[]): WorldBodyShape[] {
  const shapes: WorldBodyShape[] = [];
  const walk = (list: SceneNode[], parentPos: V3, parentQuat: QuatWXYZ, parentId: string | null, parentShape: WorldBodyShape | null) => {
    for (const node of list) {
      if (node.isPulleyRope || node.cloth) continue;
      const localPos = node.pos || [0, 0, 0];
      const off = quatRotateVec(parentQuat, localPos);
      const worldPos: V3 = [parentPos[0] + off[0], parentPos[1] + off[1], parentPos[2] + off[2]];
      const worldQuat = quatMultiply(parentQuat, nodeLocalQuat(node));

      const hasHingeOrSlide = (node.joints || []).some((j) => j.type !== 'free');
      const hasChildren = !!(node.children && node.children.length > 0);
      const isLargeStatic = !(node.joints && node.joints.length > 0) && (node.geoms?.length ?? 0) > 8;
      // Do not translate hinged/slid children, static parent containers, or
      // large multi-geom static enclosures (e.g. pachinko cabinet, curved track).
      const movable = !hasHingeOrSlide && !isLargeStatic && !(hasChildren && !(node.joints && node.joints.length > 0));

      const locals = buildLocalGeomConvexes(node);
      let nextParentShape = parentShape;
      for (let li = 0; li < locals.length; li++) {
        const shape: WorldBodyShape = {
          node, parentId, parentShape, children: [], movable,
          parentPos, parentQuat, worldPos, worldQuat, local: locals[li],
          worldVerts: [], worldNormals: [], worldEdges: [],
          aabbMin: [0, 0, 0], aabbMax: [0, 0, 0],
        };
        if (parentShape) parentShape.children.push(shape);
        updateWorldShape(shape);
        shapes.push(shape);
        if (li === 0) nextParentShape = shape;
      }

      if (node.children?.length) walk(node.children, worldPos, worldQuat, node.id, nextParentShape);
    }
  };
  walk(nodes, [0, 0, 0], [1, 0, 0, 0], null, null);
  return shapes;
}

const pairKey = (a: string, b: string) => (a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`);

/**
 * Record pairs of bodies that are ALREADY genuinely penetrating (> 0.8 mm) in
 * the nominal scene (e.g. rods buried in join blobs or intentional inserts) so
 * overlap resolution never pushes intentional intersections apart.
 */
export function collectNominalOverlaps(nodes: SceneNode[]): Set<string> {
  const shapes = collectWorldShapes(nodes);
  const out = new Set<string>();
  for (let i = 0; i < shapes.length; i++) {
    for (let j = i + 1; j < shapes.length; j++) {
      if (shapes[i].node.id === shapes[j].node.id) continue;
      const hit = satOverlap(shapes[i], shapes[j]);
      if (hit && hit.depth > 0.0008) {
        out.add(pairKey(shapes[i].node.id, shapes[j].node.id));
      }
    }
  }
  return out;
}

function translateBodyWorld(shape: WorldBodyShape, deltaWorld: V3, allShapes?: WorldBodyShape[]) {
  const localDelta = quatRotateVecInv(shape.parentQuat, deltaWorld);
  const p = shape.node.pos ? [...shape.node.pos] : [0, 0, 0];
  p[0] += localDelta[0];
  p[1] += localDelta[1];
  p[2] += localDelta[2];
  shape.node.pos = p;
  if (allShapes) {
    for (const s of allShapes) if (s.node === shape.node) updateWorldShape(s);
  } else {
    updateWorldShape(shape);
  }
}

/**
 * Iteratively separate any newly intersecting solid bodies along their exact
 * 3D SAT Minimum Translation Vector (MTV) and keep every body above z = 0.
 * Never touches pairs in `nominalOverlaps`.
 */
export function resolveImperfectOverlaps(
  nodes: SceneNode[],
  nominalOverlaps: Set<string>,
  nominalPoses?: Map<string, { pos?: number[]; quat?: number[]; euler?: number[] }>,
  clearanceM = 0.00005,
  maxIterations = 24,
): void {
  const shapes = collectWorldShapes(nodes);
  if (shapes.length === 0) return;

  // First lift any movable body whose lowest vertex dipped below the floor plane (z < 0).
  const clampFloor = (s: WorldBodyShape) => {
    if (s.movable && s.aabbMin[2] < 0) {
      translateBodyWorld(s, [0, 0, -s.aabbMin[2] + 0.00005], shapes);
    }
  };
  for (const s of shapes) clampFloor(s);

  if (shapes.length < 2) return;

  for (let iter = 0; iter < maxIterations; iter++) {
    let movedAny = false;
    for (let i = 0; i < shapes.length; i++) {
      for (let j = i + 1; j < shapes.length; j++) {
        const a = shapes[i], b = shapes[j];
        if (a.node.id === b.node.id) continue;
        if (a.parentId === b.node.id || b.parentId === a.node.id) continue;
        if (!a.movable && !b.movable) continue;
        if (nominalOverlaps.has(pairKey(a.node.id, b.node.id))) continue;
        const hit = satOverlap(a, b);
        if (!hit || hit.depth <= 1e-5) continue;

        const fullPush = hit.depth + clearanceM;
        if (a.movable && b.movable) {
          const half = fullPush * 0.5;
          translateBodyWorld(a, [-hit.axis[0] * half, -hit.axis[1] * half, -hit.axis[2] * half], shapes);
          translateBodyWorld(b, [hit.axis[0] * half, hit.axis[1] * half, hit.axis[2] * half], shapes);
          clampFloor(a);
          clampFloor(b);
        } else if (a.movable) {
          translateBodyWorld(a, [-hit.axis[0] * fullPush, -hit.axis[1] * fullPush, -hit.axis[2] * fullPush], shapes);
          clampFloor(a);
        } else {
          translateBodyWorld(b, [hit.axis[0] * fullPush, hit.axis[1] * fullPush, hit.axis[2] * fullPush], shapes);
          clampFloor(b);
        }
        movedAny = true;
      }
    }
    if (!movedAny) break;
  }

  // Safety invariant: if any movable body STILL penetrates a non-nominal
  // neighbor after SAT (e.g. a ball trapped in a 0.3 mm pachinko slot or tight
  // bore), revert that body's pose jitter back to its safe nominal pose so
  // Build Quality can never inject a step-1 penetration explosion.
  if (nominalPoses) {
    const stuckNodes = new Set<SceneNode>();
    for (let i = 0; i < shapes.length; i++) {
      for (let j = i + 1; j < shapes.length; j++) {
        const a = shapes[i], b = shapes[j];
        if (a.node.id === b.node.id) continue;
        if (a.parentId === b.node.id || b.parentId === a.node.id) continue;
        if (!a.movable && !b.movable) continue;
        if (nominalOverlaps.has(pairKey(a.node.id, b.node.id))) continue;
        const hit = satOverlap(a, b);
        if (hit && hit.depth > 0.0001) {
          if (a.movable) stuckNodes.add(a.node);
          if (b.movable) stuckNodes.add(b.node);
        }
      }
    }
    for (const node of stuckNodes) {
      const orig = nominalPoses.get(node.id);
      if (!orig) continue;
      if (orig.pos) node.pos = [...orig.pos];
      if (orig.quat) node.quat = [...orig.quat]; else delete node.quat;
      if (orig.euler) node.euler = [...orig.euler]; else delete node.euler;
    }
  }
}

/** Helper for tests: measure maximum SAT penetration depth across non-nominal pairs. */
export function maxNonNominalPenetration(nodes: SceneNode[], nominalOverlaps: Set<string>): number {
  const shapes = collectWorldShapes(nodes);
  let maxDepth = 0;
  for (let i = 0; i < shapes.length; i++) {
    for (let j = i + 1; j < shapes.length; j++) {
      if (shapes[i].node.id === shapes[j].node.id) continue;
      if (nominalOverlaps.has(pairKey(shapes[i].node.id, shapes[j].node.id))) continue;
      const hit = satOverlap(shapes[i], shapes[j]);
      if (hit && hit.depth > maxDepth) maxDepth = hit.depth;
    }
  }
  return maxDepth;
}

export type { SceneGeom };

// ---------------------------------------------------------------------------
// MCP commands for procedural geometry:
//   - RUN_MESH_SCRIPT  (physics_run_mesh_script)
//   - LOFT_SPLINE      (physics_loft_spline)
//   - CREATE_SDF       (physics_create_sdf)
// ---------------------------------------------------------------------------

import { useStore } from '../../store/useStore';
import type { SceneGeom, SceneNode } from '../../types/scene';
import { colliderCopyOf, denseFingerprintOf, denseImportNote } from '../../utils/denseMesh';
import {
  finalizeProceduralMesh,
  loftSpline,
  sdBox,
  sdCapsule,
  sdCone,
  sdCylinder,
  sdEllipsoid,
  sdfToMesh,
  sdSphere,
  sdTaperedCapsule,
  sdTorus,
  smax,
  smin,
  ssub,
  type FinalizedProceduralMesh,
  type LoftSplineOptions,
} from '../../utils/proceduralMeshLib';
import { runProceduralMeshScript } from '../../utils/proceduralMeshClient';
import { restingPos } from '../../utils/spawnPlacement';
import { findNodeInScene, isFiniteNumber, isFiniteVec3, isPlainObject, type Msg } from './bridgeUtils';
import { vecMToMm } from './mcpUnits';
import { settleScene } from './settleScene';
import type { McpCommands } from './types';

// ---------------------------------------------------------------------------
// Shared commit helper: adds or hot-swaps a finalized procedural mesh body
// ---------------------------------------------------------------------------

async function commitProceduralMesh(opts: {
  finalized: FinalizedProceduralMesh;
  name?: string;
  pos?: unknown;
  dynamic?: unknown;
  replaceId?: unknown;
  rgba?: unknown;
  meshScript?: string;
  defaultPrefix: string;
  warnings?: string[];
  elapsedMs?: number;
}) {
  const { finalized, pos, dynamic, replaceId, rgba, meshScript, defaultPrefix, elapsedMs } = opts;
  const warnings = [...(opts.warnings ?? [])];

  if (replaceId !== undefined && typeof replaceId !== 'string') {
    return { ok: false, error: 'replaceId must be a string' };
  }
  if (pos !== undefined && !isFiniteVec3(pos)) {
    return { ok: false, error: 'pos must be [x, y, z] of finite numbers in millimetres' };
  }
  if (dynamic !== undefined && typeof dynamic !== 'boolean') {
    return { ok: false, error: 'dynamic must be a boolean' };
  }
  if (rgba !== undefined) {
    const okRgba =
      Array.isArray(rgba) &&
      (rgba.length === 3 || rgba.length === 4) &&
      rgba.every((v) => typeof v === 'number' && Number.isFinite(v));
    if (!okRgba) {
      return { ok: false, error: 'rgba must be [r, g, b] or [r, g, b, a] of finite numbers in 0..1.' };
    }
  }

  const replacing = replaceId ? findNodeInScene(useStore.getState().sceneGraph.nodes, replaceId) : null;
  if (replaceId && !replacing) {
    return { ok: false, error: `No body called '${replaceId}' to replace.` };
  }

  const dynamicBool = typeof dynamic === 'boolean' ? dynamic : undefined;
  const dynamicNow =
    dynamicBool ??
    (replacing
      ? replacing.geoms?.[0]?.dynamic !== false && (replacing.joints?.length ?? 0) > 0
      : true);

  const collider = await colliderCopyOf(finalized.renderVertices, finalized.faces);
  if (collider) {
    warnings.push(denseImportNote(collider));
  }

  // Re-read fresh scene nodes after awaiting colliderCopyOf
  const currentNodes = useStore.getState().sceneGraph.nodes || [];
  const freshReplacing = replaceId ? findNodeInScene(currentNodes, replaceId) : null;
  if (replaceId && !freshReplacing) {
    return { ok: false, error: `Body '${replaceId}' was deleted while building the mesh.` };
  }

  const id = freshReplacing?.id ?? `${defaultPrefix}_${Math.random().toString(36).slice(2, 7)}`;
  const effectiveName = (typeof opts.name === 'string' && opts.name.trim()) || freshReplacing?.name || id;
  const isDynamic = dynamicNow !== false;
  const joints = isDynamic ? [{ name: `${id}_free`, type: 'free' as const }] : [];
  const nodePos: [number, number, number] = isFiniteVec3(pos)
    ? [pos[0] / 1000, pos[1] / 1000, pos[2] / 1000]
    : [0, 0, 0];

  const validRgba =
    Array.isArray(rgba) &&
    (rgba.length === 3 || rgba.length === 4) &&
    rgba.every((v) => typeof v === 'number' && Number.isFinite(v))
      ? [rgba[0], rgba[1], rgba[2], rgba[3] ?? 1]
      : undefined;

  const geom: SceneGeom = {
    name: `${id}_geom`,
    type: 'mesh',
    size: [1],
    vertices: finalized.vertices,
    faces: finalized.faces,
    renderVertices: finalized.renderVertices,
    ...(finalized.paint ? { paint: finalized.paint } : {}),
    ...(validRgba ? { rgba: validRgba } : {}),
    ...(collider ? { colliderVertices: collider.colliderVertices, colliderFaces: collider.colliderFaces } : {}),
    dynamic: isDynamic,
  };
  if (collider) {
    geom.denseColliderOf = denseFingerprintOf(geom) ?? collider.source;
  }

  const newNode: SceneNode = {
    id,
    name: effectiveName,
    pos: nodePos,
    ...(meshScript ? { meshScript } : {}),
    geoms: [geom],
    joints,
    children: [],
  };

  let updatedNodes: SceneNode[];
  if (freshReplacing) {
    const keepRgba = validRgba ?? freshReplacing.geoms?.[0]?.rgba;
    const swapped: SceneNode = {
      ...newNode,
      pos: isFiniteVec3(pos) ? nodePos : freshReplacing.pos,
      ...(freshReplacing.quat ? { quat: freshReplacing.quat } : {}),
      ...(freshReplacing.euler ? { euler: freshReplacing.euler } : {}),
      joints:
        dynamicBool === false
          ? []
          : dynamicBool === true && !(freshReplacing.joints?.length)
            ? newNode.joints
            : (freshReplacing.joints ?? newNode.joints),
      children: freshReplacing.children ?? [],
      geoms: newNode.geoms.map((g, i) => (i === 0 && keepRgba ? { ...g, rgba: keepRgba } : g)),
    };
    const put = (list: SceneNode[]): SceneNode[] =>
      list.map((n) => (n.id === freshReplacing.id ? swapped : { ...n, children: put(n.children || []) }));
    updatedNodes = put(currentNodes);
  } else {
    if (!isFiniteVec3(pos)) {
      const extent = {
        ...newNode,
        pos: [0, 0, 0],
        geoms: [{ type: 'mesh', renderVertices: finalized.renderVertices, faces: finalized.faces } as SceneGeom],
      };
      newNode.pos = restingPos(extent, currentNodes, [0, 0]);
    }
    updatedNodes = [...currentNodes, newNode];
  }

  const res = await settleScene(updatedNodes, { replacesScene: false });
  return {
    ok: res.ok,
    ...(res.error ? { error: res.error } : {}),
    ...(res.collisionPending ? { collisionPending: res.collisionPending } : {}),
    ...(res.note ? { note: res.note } : {}),
    nodeId: id,
    name: effectiveName,
    ...(freshReplacing ? { replaced: true } : {}),
    posMm: vecMToMm((updatedNodes.length && findNodeInScene(updatedNodes, id)?.pos) || newNode.pos),
    hasVertexColors: Boolean(finalized.paint),
    ...(finalized.paint ? { paintedVertCount: finalized.paint.idx.length } : {}),
    ...(collider ? { colliderFaceCount: collider.colliderTriangles } : {}),
    ...(warnings.length ? { warnings } : {}),
    stats: {
      ...finalized.stats,
      ...(elapsedMs !== undefined ? { elapsedMs } : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// Declarative SDF tree compiler (for `physics_create_sdf`)
// ---------------------------------------------------------------------------

type Vec3 = [number, number, number];

export type SdfTreeNode =
  | { op: 'union'; children: SdfTreeNode[] }
  | { op: 'smooth_union'; k?: number; children: SdfTreeNode[] }
  | { op: 'intersect'; children: SdfTreeNode[] }
  | { op: 'smooth_intersect'; k?: number; children: SdfTreeNode[] }
  | { op: 'subtract'; a: SdfTreeNode; b: SdfTreeNode }
  | { op: 'subtract'; children: [SdfTreeNode, SdfTreeNode] }
  | { op: 'smooth_subtract'; k?: number; a: SdfTreeNode; b: SdfTreeNode }
  | { op: 'smooth_subtract'; k?: number; children: [SdfTreeNode, SdfTreeNode] }
  | { type: 'sphere'; center?: Vec3; radius: number }
  | { type: 'ellipsoid'; center?: Vec3; radii: Vec3 }
  | { type: 'box'; center?: Vec3; size: Vec3; radius?: number }
  | { type: 'capsule'; a: Vec3; b: Vec3; radius: number }
  | { type: 'tapered_capsule'; a: Vec3; b: Vec3; r1: number; r2: number }
  | { type: 'cone'; a: Vec3; b: Vec3; r1: number; r2: number }
  | { type: 'cylinder'; a: Vec3; b: Vec3; radius: number }
  | { type: 'torus'; center?: Vec3; majorRadius: number; minorRadius: number };

interface CompiledSdf {
  fn: (x: number, y: number, z: number) => number;
  min: Vec3;
  max: Vec3;
}

function asVec3(v: unknown, fallback: Vec3, label: string): Vec3 {
  if (v === undefined) return fallback;
  if (!isFiniteVec3(v)) throw new Error(`${label} must be [x, y, z] of finite numbers.`);
  return [v[0], v[1], v[2]];
}

function asPosNum(v: unknown, label: string): number {
  if (!isFiniteNumber(v) || v <= 0) throw new Error(`${label} must be a positive finite number.`);
  return v;
}

function asNonNegNum(v: unknown, fallback: number, label: string): number {
  if (v === undefined) return fallback;
  if (!isFiniteNumber(v) || v < 0) throw new Error(`${label} must be a non-negative finite number.`);
  return v;
}

function assertAllowedKeys(
  node: Record<string, unknown>,
  label: string,
  allowed: readonly string[],
  hints: Record<string, string> = {},
): void {
  for (const key of Object.keys(node)) {
    if (node[key] === undefined) continue;
    if (!allowed.includes(key)) {
      const hint = hints[key] ? ` ${hints[key]}` : '';
      throw new Error(
        `Unknown key '${key}' on SDF ${label}.${hint} Allowed keys: ${allowed.join(', ')}.`,
      );
    }
  }
}

const CENTER_HINTS: Record<string, string> = {
  pos: "Use 'center: [x, y, z]' instead of 'pos'.",
  position: "Use 'center: [x, y, z]' instead of 'position'.",
};

const ENDPOINT_HINTS = (prim: string): Record<string, string> => ({
  p0: `'${prim}' takes 'a: [x, y, z]' and 'b: [x, y, z]' endpoints (not 'p0'/'p1').`,
  p1: `'${prim}' takes 'a: [x, y, z]' and 'b: [x, y, z]' endpoints (not 'p0'/'p1').`,
  start: `'${prim}' takes 'a: [x, y, z]' and 'b: [x, y, z]' endpoints (not 'start'/'end').`,
  end: `'${prim}' takes 'a: [x, y, z]' and 'b: [x, y, z]' endpoints (not 'start'/'end').`,
  from: `'${prim}' takes 'a: [x, y, z]' and 'b: [x, y, z]' endpoints (not 'from'/'to').`,
  to: `'${prim}' takes 'a: [x, y, z]' and 'b: [x, y, z]' endpoints (not 'from'/'to').`,
});

export function compileSdfTree(node: unknown): CompiledSdf {
  if (!isPlainObject(node)) {
    throw new Error('SDF tree node must be a plain object.');
  }

  // Boolean operators
  if (typeof node.op === 'string') {
    const op = node.op;
    if (op === 'union' || op === 'smooth_union' || op === 'intersect' || op === 'smooth_intersect') {
      const isSmooth = op.startsWith('smooth_');
      assertAllowedKeys(
        node,
        `op '${op}'`,
        isSmooth ? ['op', 'children', 'k'] : ['op', 'children'],
        {
          a: `SDF op '${op}' takes a 'children: [...]' array (not 'a'/'b').`,
          b: `SDF op '${op}' takes a 'children: [...]' array (not 'a'/'b').`,
        },
      );
      if (!Array.isArray(node.children) || node.children.length === 0) {
        throw new Error(`SDF op '${op}' requires a non-empty 'children' array.`);
      }
      const compiled = node.children.map(compileSdfTree);
      const k = asNonNegNum(node.k, 0, `${op}.k`);
      const pad = isSmooth ? k * 0.5 : 0;
      const min: Vec3 = [
        Math.min(...compiled.map((c) => c.min[0])) - pad,
        Math.min(...compiled.map((c) => c.min[1])) - pad,
        Math.min(...compiled.map((c) => c.min[2])) - pad,
      ];
      const max: Vec3 = [
        Math.max(...compiled.map((c) => c.max[0])) + pad,
        Math.max(...compiled.map((c) => c.max[1])) + pad,
        Math.max(...compiled.map((c) => c.max[2])) + pad,
      ];
      const fns = compiled.map((c) => c.fn);
      return {
        min,
        max,
        fn: (x, y, z) => {
          let acc = fns[0](x, y, z);
          for (let i = 1; i < fns.length; i++) {
            const d = fns[i](x, y, z);
            if (op === 'union') acc = acc < d ? acc : d;
            else if (op === 'smooth_union') acc = smin(acc, d, k);
            else if (op === 'intersect') acc = acc > d ? acc : d;
            else acc = smax(acc, d, k);
          }
          return acc;
        },
      };
    }

    if (op === 'subtract' || op === 'smooth_subtract') {
      const isSmooth = op === 'smooth_subtract';
      assertAllowedKeys(
        node,
        `op '${op}'`,
        isSmooth ? ['op', 'a', 'b', 'children', 'k'] : ['op', 'a', 'b', 'children'],
      );
      let aNode: unknown;
      let bNode: unknown;
      if (node.a !== undefined || node.b !== undefined) {
        if (node.a === undefined || node.b === undefined) {
          throw new Error(
            `SDF op '${op}' requires both 'a' and 'b' SDF node objects (or a 2-element 'children: [a, b]' array).`,
          );
        }
        aNode = node.a;
        bNode = node.b;
      } else if (Array.isArray(node.children)) {
        if (node.children.length !== 2) {
          throw new Error(
            `SDF op '${op}' requires 'a' and 'b' (or 'children' with exactly 2 elements [a, b]; got ${node.children.length}).`,
          );
        }
        aNode = node.children[0];
        bNode = node.children[1];
      } else {
        throw new Error(
          `SDF op '${op}' requires 'a' and 'b' SDF node objects (or a 2-element 'children: [a, b]' array).`,
        );
      }
      const a = compileSdfTree(aNode);
      const b = compileSdfTree(bNode);
      const k = asNonNegNum(node.k, 0, `${op}.k`);
      return {
        min: a.min,
        max: a.max,
        fn:
          op === 'subtract'
            ? (x, y, z) => Math.max(a.fn(x, y, z), -b.fn(x, y, z))
            : (x, y, z) => ssub(a.fn(x, y, z), b.fn(x, y, z), k),
      };
    }

    throw new Error(`Unknown SDF op '${op}'. Use union, smooth_union, subtract, smooth_subtract, intersect, or smooth_intersect.`);
  }

  // Primitives
  const type = node.type;
  if (type === 'sphere') {
    assertAllowedKeys(node, 'sphere', ['type', 'center', 'radius'], {
      ...CENTER_HINTS,
      r: "Use 'radius' instead of 'r'.",
    });
    const [cx, cy, cz] = asVec3(node.center, [0, 0, 0], 'sphere.center');
    const r = asPosNum(node.radius, 'sphere.radius');
    return {
      min: [cx - r, cy - r, cz - r],
      max: [cx + r, cy + r, cz + r],
      fn: (x, y, z) => sdSphere(x, y, z, cx, cy, cz, r),
    };
  }
  if (type === 'ellipsoid') {
    assertAllowedKeys(node, 'ellipsoid', ['type', 'center', 'radii'], {
      ...CENTER_HINTS,
      radius: "Use 'radii: [rx, ry, rz]' for ellipsoid.",
      size: "Use 'radii: [rx, ry, rz]' (semi-axes) for ellipsoid.",
      halfExtents: "Use 'radii: [rx, ry, rz]' for ellipsoid.",
    });
    const [cx, cy, cz] = asVec3(node.center, [0, 0, 0], 'ellipsoid.center');
    const [rx, ry, rz] = asVec3(node.radii, [10, 10, 10], 'ellipsoid.radii');
    if (!(rx > 0 && ry > 0 && rz > 0)) throw new Error('ellipsoid.radii must be positive.');
    return {
      min: [cx - rx, cy - ry, cz - rz],
      max: [cx + rx, cy + ry, cz + rz],
      fn: (x, y, z) => sdEllipsoid(x, y, z, cx, cy, cz, rx, ry, rz),
    };
  }
  if (type === 'box') {
    assertAllowedKeys(node, 'box', ['type', 'center', 'size', 'radius'], {
      ...CENTER_HINTS,
      halfExtents: "'box' takes 'size: [sx, sy, sz]' (full extents in mm, not half-extents).",
      halfSize: "'box' takes 'size: [sx, sy, sz]' (full extents in mm, not half-extents).",
      extents: "'box' takes 'size: [sx, sy, sz]' (full extents in mm).",
      dimensions: "'box' takes 'size: [sx, sy, sz]' (full extents in mm).",
      r: "Use 'radius' for box corner rounding.",
    });
    const [cx, cy, cz] = asVec3(node.center, [0, 0, 0], 'box.center');
    const [sx, sy, sz] = asVec3(node.size, [20, 20, 20], 'box.size');
    if (!(sx > 0 && sy > 0 && sz > 0)) throw new Error('box.size must be positive full dimensions [sx, sy, sz] in mm.');
    const r = asNonNegNum(node.radius, 0, 'box.radius');
    const hx = sx / 2, hy = sy / 2, hz = sz / 2;
    return {
      min: [cx - hx, cy - hy, cz - hz],
      max: [cx + hx, cy + hy, cz + hz],
      fn: (x, y, z) => sdBox(x, y, z, cx, cy, cz, hx, hy, hz, r),
    };
  }
  if (type === 'capsule') {
    assertAllowedKeys(node, 'capsule', ['type', 'a', 'b', 'radius'], {
      ...ENDPOINT_HINTS('capsule'),
      r: "Use 'radius' instead of 'r'.",
    });
    const [ax, ay, az] = asVec3(node.a, [0, 0, 0], 'capsule.a');
    const [bx, by, bz] = asVec3(node.b, [0, 0, 20], 'capsule.b');
    const r = asPosNum(node.radius, 'capsule.radius');
    return {
      min: [Math.min(ax, bx) - r, Math.min(ay, by) - r, Math.min(az, bz) - r],
      max: [Math.max(ax, bx) + r, Math.max(ay, by) + r, Math.max(az, bz) + r],
      fn: (x, y, z) => sdCapsule(x, y, z, ax, ay, az, bx, by, bz, r),
    };
  }
  if (type === 'tapered_capsule') {
    assertAllowedKeys(node, 'tapered_capsule', ['type', 'a', 'b', 'r1', 'r2'], {
      ...ENDPOINT_HINTS('tapered_capsule'),
      radius1: "Use 'r1' and 'r2' for tapered_capsule.",
      radius2: "Use 'r1' and 'r2' for tapered_capsule.",
      ra: "Use 'r1' and 'r2' for tapered_capsule.",
      rb: "Use 'r1' and 'r2' for tapered_capsule.",
    });
    const [ax, ay, az] = asVec3(node.a, [0, 0, 0], 'tapered_capsule.a');
    const [bx, by, bz] = asVec3(node.b, [0, 0, 20], 'tapered_capsule.b');
    const r1 = asPosNum(node.r1, 'tapered_capsule.r1');
    const r2 = asPosNum(node.r2, 'tapered_capsule.r2');
    const rMax = Math.max(r1, r2);
    return {
      min: [Math.min(ax, bx) - rMax, Math.min(ay, by) - rMax, Math.min(az, bz) - rMax],
      max: [Math.max(ax, bx) + rMax, Math.max(ay, by) + rMax, Math.max(az, bz) + rMax],
      fn: (x, y, z) => sdTaperedCapsule(x, y, z, ax, ay, az, bx, by, bz, r1, r2),
    };
  }
  if (type === 'cone') {
    assertAllowedKeys(node, 'cone', ['type', 'a', 'b', 'r1', 'r2'], {
      ...ENDPOINT_HINTS('cone'),
      radius1: "Use 'r1' and 'r2' for cone.",
      radius2: "Use 'r1' and 'r2' for cone.",
      ra: "Use 'r1' and 'r2' for cone.",
      rb: "Use 'r1' and 'r2' for cone.",
    });
    const [ax, ay, az] = asVec3(node.a, [0, 0, 0], 'cone.a');
    const [bx, by, bz] = asVec3(node.b, [0, 0, 20], 'cone.b');
    const r1 = asNonNegNum(node.r1, 10, 'cone.r1');
    const r2 = asNonNegNum(node.r2, 0, 'cone.r2');
    const rMax = Math.max(r1, r2);
    return {
      min: [Math.min(ax, bx) - rMax, Math.min(ay, by) - rMax, Math.min(az, bz) - rMax],
      max: [Math.max(ax, bx) + rMax, Math.max(ay, by) + rMax, Math.max(az, bz) + rMax],
      fn: (x, y, z) => sdCone(x, y, z, ax, ay, az, bx, by, bz, r1, r2),
    };
  }
  if (type === 'cylinder') {
    assertAllowedKeys(node, 'cylinder', ['type', 'a', 'b', 'radius'], {
      ...ENDPOINT_HINTS('cylinder'),
      center: "'cylinder' takes 'a: [x, y, z]' and 'b: [x, y, z]' endpoints plus 'radius' (e.g. a: [cx, cy, cz - h/2], b: [cx, cy, cz + h/2]).",
      height: "'cylinder' takes 'a: [x, y, z]' and 'b: [x, y, z]' endpoints plus 'radius' (e.g. a: [cx, cy, cz - h/2], b: [cx, cy, cz + h/2]).",
      r: "Use 'radius' instead of 'r'.",
    });
    const [ax, ay, az] = asVec3(node.a, [0, 0, 0], 'cylinder.a');
    const [bx, by, bz] = asVec3(node.b, [0, 0, 20], 'cylinder.b');
    const r = asPosNum(node.radius, 'cylinder.radius');
    return {
      min: [Math.min(ax, bx) - r, Math.min(ay, by) - r, Math.min(az, bz) - r],
      max: [Math.max(ax, bx) + r, Math.max(ay, by) + r, Math.max(az, bz) + r],
      fn: (x, y, z) => sdCylinder(x, y, z, ax, ay, az, bx, by, bz, r),
    };
  }
  if (type === 'torus') {
    assertAllowedKeys(node, 'torus', ['type', 'center', 'majorRadius', 'minorRadius'], {
      ...CENTER_HINTS,
      R: "Use 'majorRadius' instead of 'R'.",
      r: "Use 'minorRadius' instead of 'r'.",
      major: "Use 'majorRadius' instead of 'major'.",
      minor: "Use 'minorRadius' instead of 'minor'.",
      tubeRadius: "Use 'minorRadius' instead of 'tubeRadius'.",
    });
    const [cx, cy, cz] = asVec3(node.center, [0, 0, 0], 'torus.center');
    const majorR = asPosNum(node.majorRadius, 'torus.majorRadius');
    const minorR = asPosNum(node.minorRadius, 'torus.minorRadius');
    const rXY = majorR + minorR;
    return {
      min: [cx - rXY, cy - rXY, cz - minorR],
      max: [cx + rXY, cy + rXY, cz + minorR],
      fn: (x, y, z) => sdTorus(x, y, z, cx, cy, cz, majorR, minorR),
    };
  }

  throw new Error(
    `Unknown SDF node type '${String(type)}'. Use sphere, ellipsoid, box, capsule, tapered_capsule, cone, cylinder, torus, or an op node.`,
  );
}

// ---------------------------------------------------------------------------
// MCP Command Handlers
// ---------------------------------------------------------------------------

export const proceduralCommands: McpCommands = {
  RUN_MESH_SCRIPT: async (msg) => {
    const { code, name, pos, dynamic, replaceId, rgba, timeoutMs } = msg as Msg<{
      code?: unknown;
      name?: unknown;
      pos?: unknown;
      dynamic?: unknown;
      replaceId?: unknown;
      rgba?: unknown;
      timeoutMs?: unknown;
    }>;

    if (typeof code !== 'string' || !code.trim()) {
      return { ok: false, error: 'code must be a non-empty JavaScript snippet returning a procedural mesh.' };
    }
    if (timeoutMs !== undefined && (!isFiniteNumber(timeoutMs) || timeoutMs <= 0)) {
      return { ok: false, error: 'timeoutMs must be a positive finite number.' };
    }

    try {
      const result = await runProceduralMeshScript(code, {
        timeoutMs: typeof timeoutMs === 'number' ? timeoutMs : undefined,
      });
      return commitProceduralMesh({
        finalized: result,
        name: typeof name === 'string' ? name : undefined,
        pos,
        dynamic,
        replaceId,
        rgba,
        meshScript: code,
        defaultPrefix: 'proc',
        warnings: result.warnings,
        elapsedMs: result.elapsedMs,
      });
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  },

  LOFT_SPLINE: async (msg) => {
    const {
      points, radii, twistDeg, segments, radialSegments, frame, flattenBaseZ, capEnds, closed,
      name, pos, dynamic, replaceId, rgba,
    } = msg as Msg<Record<string, unknown>>;

    if (!Array.isArray(points) || points.length < 2 || !points.every(isFiniteVec3)) {
      return { ok: false, error: 'points must be an array of at least 2 [x, y, z] coordinates in mm.' };
    }
    if (frame !== undefined && frame !== 'horizon' && frame !== 'parallel') {
      return { ok: false, error: "frame must be 'horizon' or 'parallel'." };
    }
    if (flattenBaseZ !== undefined && !isFiniteNumber(flattenBaseZ)) {
      return { ok: false, error: 'flattenBaseZ must be a finite number in mm.' };
    }
    if (radii !== undefined) {
      const validRadItem = (v: unknown): boolean =>
        (isFiniteNumber(v) && v > 0) ||
        (Array.isArray(v) && v.length === 2 && isFiniteNumber(v[0]) && v[0] > 0 && isFiniteNumber(v[1]) && v[1] > 0);
      const validRadii =
        validRadItem(radii) ||
        (Array.isArray(radii) && radii.length > 0 && radii.every(validRadItem));
      if (!validRadii) {
        return { ok: false, error: 'radii must be a positive number, [rx, ry], or a non-empty array of positive numbers / [rx, ry] pairs.' };
      }
    }

    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    try {
      const mesh = loftSpline({
        points: points as [number, number, number][],
        radii: radii as LoftSplineOptions['radii'],
        twistDeg: isFiniteNumber(twistDeg) ? twistDeg : undefined,
        segments: isFiniteNumber(segments) ? segments : undefined,
        radialSegments: isFiniteNumber(radialSegments) ? radialSegments : undefined,
        frame: frame as 'horizon' | 'parallel' | undefined,
        flattenBaseZ: isFiniteNumber(flattenBaseZ) ? flattenBaseZ : undefined,
        capEnds: typeof capEnds === 'boolean' ? capEnds : undefined,
        closed: typeof closed === 'boolean' ? closed : undefined,
      });
      const finalized = finalizeProceduralMesh(mesh);
      const elapsedMs = Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0);
      return commitProceduralMesh({
        finalized,
        name: typeof name === 'string' ? name : undefined,
        pos,
        dynamic,
        replaceId,
        rgba,
        defaultPrefix: 'loft',
        elapsedMs,
      });
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  },

  CREATE_SDF: async (msg) => {
    const {
      tree, resolutionMm, resolution, smoothPasses, bounds,
      name, pos, dynamic, replaceId, rgba,
    } = msg as Msg<Record<string, unknown>>;

    if (!isPlainObject(tree)) {
      return { ok: false, error: 'tree must be a declarative SDF node object (primitive or boolean op).' };
    }
    if (bounds !== undefined) {
      if (!isPlainObject(bounds) || !isFiniteVec3(bounds.min) || !isFiniteVec3(bounds.max)) {
        return { ok: false, error: 'bounds must be { min: [x, y, z], max: [x, y, z] } of finite numbers in mm.' };
      }
    }

    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    try {
      const compiled = compileSdfTree(tree);
      let min = compiled.min;
      let max = compiled.max;
      if (isPlainObject(bounds) && isFiniteVec3(bounds.min) && isFiniteVec3(bounds.max)) {
        min = [bounds.min[0], bounds.min[1], bounds.min[2]];
        max = [bounds.max[0], bounds.max[1], bounds.max[2]];
      }
      const mesh = sdfToMesh(compiled.fn, {
        min,
        max,
        resolutionMm: isFiniteNumber(resolutionMm) ? resolutionMm : undefined,
        resolution: isFiniteNumber(resolution) ? resolution : undefined,
        smoothPasses: isFiniteNumber(smoothPasses) ? smoothPasses : 2,
      });
      const finalized = finalizeProceduralMesh(mesh);
      const elapsedMs = Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0);
      return commitProceduralMesh({
        finalized,
        name: typeof name === 'string' ? name : undefined,
        pos,
        dynamic,
        replaceId,
        rgba,
        defaultPrefix: 'sdf',
        elapsedMs,
      });
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  },
};

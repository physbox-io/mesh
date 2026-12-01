// ---------------------------------------------------------------------------
// Badly-madeness / Build Imperfection — pure, store-free, deterministic.
//
// Models real-world construction flaws without ever mutating authored CAD
// geometry or fabrication exports:
//   - Assembly misalignment ("trembly hands"): position & lean jitter
//   - Joint flimsiness & scatter: softened solref/solimp, weakened & scattered
//     weld/blob/crumple limits, occasional poorly seated joints, hinge/slide
//     friction & axis scatter
//   - Part tolerances & failure: per-axis size jitter, mass/density scatter,
//     material-strength scatter, and implicit load-failure on slender members
//   - Garment seam fragility: seam & tie rip thresholds for XPBD cloth
//
// Deterministic per (seed, nodeId, tag) so adding/removing an unrelated body
// never scrambles the rest of the scene, and 'off' is a guaranteed no-op.
// ---------------------------------------------------------------------------

import type { BadlyMadeLevel, LoadStrength, SceneGeom, SceneJoint, SceneNode } from '../types/scene';
import { deformMaterial } from './deformMaterials';
import { isJoinBlob } from './joinMaterials';
import { memberShape } from './memberStrength';
import { nodeLocalQuat, quatMultiply, quatRotateVec, type QuatWXYZ } from './sceneTree';
import { bodyLocalCentroid, buildLocalConvex, collectNominalOverlaps, resolveImperfectOverlaps } from './imperfectionSeparation';

/** A flimsy, breakable glue weld between two physically touching unstuck parts. */
export interface ImperfectGlueWeld {
  bodyAId: string;
  bodyBId: string;
  /** World-space contact midpoint between the two touching parts. */
  anchorWorld: [number, number, number];
  forceN: number;
  torqueNm: number;
}

export interface BadlyMadeProfile {
  id: BadlyMadeLevel;
  label: string;
  description: string;
  /** Assembly position jitter (half-range in metres) for free/dynamic bodies. */
  posJitterM: number;
  /** Assembly angular lean jitter (half-range in degrees). */
  angleJitterDeg: number;
  /** Primitive geom per-axis size jitter fraction (e.g. 0.02 = ±2%). */
  sizeJitterFrac: number;
  /** Mass/density scatter fraction (e.g. 0.1 = ±10%). */
  massJitterFrac: number;
  /** Joint flimsiness in [0..1] (softens weld/pin solref & solimp). */
  jointFlimsiness: number;
  /** Mean multiplier on joint/weld/blob break strengths (1.0 = nominal). */
  jointStrengthScale: number;
  /** Mean multiplier on member/part/impact strengths (1.0 = nominal). */
  partStrengthScale: number;
  /** Half-range log-scatter on strength multipliers (e.g. 0.35 = ~±35%). */
  strengthScatter: number;
  /** Probability [0..1] that a join-blob connection is "badly seated" (0.2× strength). */
  badJointChance: number;
  /** Friction / damping scatter fraction on hinges and slides. */
  jointFrictionScatter: number;
  /** When true, unconfigured free slender members get inferred loadStrength. */
  implicitMemberFailure: boolean;
  /** When > 0, unconfigured welds get a default finite break force (N per kg of body mass, floored). */
  defaultWeldBreakNPerKg: number;
  /** Garment seam/tie rip fragility in [0..1] (0 = never rips, 1 = very fragile seams). */
  garmentFragility: number;
  /** When true, rigidly-parented multi-part static assemblies (e.g. birdhouse panels) come unglued. */
  unstickRigidParts: boolean;
  /** Fraction [0..1] of unstuck rigid panels that have no glue left at all (rest get flimsy weak welds). */
  ungluedChance: number;
}

export const BADLY_MADE_PROFILES: ReadonlyArray<BadlyMadeProfile> = [
  {
    id: 'off',
    label: 'Perfection (Off)',
    description: 'Exact CAD geometry, rigid nominal joints, and full material strength.',
    posJitterM: 0,
    angleJitterDeg: 0,
    sizeJitterFrac: 0,
    massJitterFrac: 0,
    jointFlimsiness: 0,
    jointStrengthScale: 1,
    partStrengthScale: 1,
    strengthScatter: 0,
    badJointChance: 0,
    jointFrictionScatter: 0,
    implicitMemberFailure: false,
    defaultWeldBreakNPerKg: 0,
    garmentFragility: 0,
    unstickRigidParts: false,
    ungluedChance: 0,
  },
  {
    id: 'workshop',
    label: 'Workshop Tolerance',
    description: 'Tight shop tolerances (±0.4 mm, ±0.5°, ±1.2% size, mild strength scatter).',
    posJitterM: 0.0004,
    angleJitterDeg: 0.5,
    sizeJitterFrac: 0.012,
    massJitterFrac: 0.04,
    jointFlimsiness: 0.15,
    jointStrengthScale: 0.88,
    partStrengthScale: 0.9,
    strengthScatter: 0.15,
    badJointChance: 0,
    jointFrictionScatter: 0.15,
    implicitMemberFailure: false,
    defaultWeldBreakNPerKg: 0,
    garmentFragility: 0.15,
    unstickRigidParts: false,
    ungluedChance: 0,
  },
  {
    id: 'handbuilt',
    label: 'Hand-Built',
    description: 'Careful human assembly (±1.5 mm, ±2°, ±3.5% size mismatch, noticeable joint flex & scatter).',
    posJitterM: 0.0015,
    angleJitterDeg: 2.0,
    sizeJitterFrac: 0.035,
    massJitterFrac: 0.08,
    jointFlimsiness: 0.4,
    jointStrengthScale: 0.6,
    partStrengthScale: 0.7,
    strengthScatter: 0.28,
    badJointChance: 0.05,
    jointFrictionScatter: 0.25,
    implicitMemberFailure: false,
    defaultWeldBreakNPerKg: 60,
    garmentFragility: 0.4,
    unstickRigidParts: false,
    ungluedChance: 0,
  },
  {
    id: 'sloppy',
    label: 'Sloppy',
    description: 'Rushed, crooked build (±3.5 mm, ±4.5°, ±7% size mismatch, loose/unglued panels, fragile parts & seams).',
    posJitterM: 0.0035,
    angleJitterDeg: 4.5,
    sizeJitterFrac: 0.07,
    massJitterFrac: 0.14,
    jointFlimsiness: 0.7,
    jointStrengthScale: 0.3,
    partStrengthScale: 0.42,
    strengthScatter: 0.4,
    badJointChance: 0.15,
    jointFrictionScatter: 0.4,
    implicitMemberFailure: true,
    defaultWeldBreakNPerKg: 25,
    garmentFragility: 0.7,
    unstickRigidParts: true,
    ungluedChance: 0.4,
  },
  {
    id: 'poorly_handmade',
    label: 'Poorly Handmade',
    description: 'Trembly hands, terrible glue, misshapen panels — birdhouses and spaghetti towers collapse right on Run.',
    posJitterM: 0.007,
    angleJitterDeg: 8.0,
    sizeJitterFrac: 0.12,
    massJitterFrac: 0.22,
    jointFlimsiness: 1.0,
    jointStrengthScale: 0.1,
    partStrengthScale: 0.16,
    strengthScatter: 0.5,
    badJointChance: 0.35,
    jointFrictionScatter: 0.55,
    implicitMemberFailure: true,
    defaultWeldBreakNPerKg: 10,
    garmentFragility: 1.0,
    unstickRigidParts: true,
    ungluedChance: 1.0,
  },
];

const PROFILE_MAP = new Map<string, BadlyMadeProfile>(BADLY_MADE_PROFILES.map((p) => [p.id, p]));

export function isBadlyMadeLevel(value: unknown): value is BadlyMadeLevel {
  return typeof value === 'string' && PROFILE_MAP.has(value);
}

export function badlyMadeProfileOf(level: BadlyMadeLevel | undefined): BadlyMadeProfile {
  return (level && PROFILE_MAP.get(level)) ?? BADLY_MADE_PROFILES[0];
}

// ---- Deterministic PRNG keyed by (seed, key) ------------------------------

function fnv1a32(str: string, seed: number): number {
  let h = (2166136261 ^ (seed | 0)) >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

/** Deterministic uniform float in [0, 1) for a given (seed, key). */
export function seededUnit(seed: number, key: string): number {
  let a = fnv1a32(key, seed);
  // Mulberry32 finalizer
  a = (a + 0x6d2b79f5) | 0;
  let t = Math.imul(a ^ (a >>> 15), 1 | a);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

/** Deterministic symmetric float in [-1, 1] (triangular distribution for natural bell-like scatter). */
export function seededSigned(seed: number, key: string): number {
  const u1 = seededUnit(seed, `${key}#a`);
  const u2 = seededUnit(seed, `${key}#b`);
  return u1 + u2 - 1;
}

/**
 * Deterministic positive strength multiplier for a joint or part.
 * Combines mean scale with log-normal-like scatter, clamped away from zero.
 */
export function strengthMultiplier(
  baseScale: number,
  scatter: number,
  seed: number,
  key: string,
  badChance = 0,
): number {
  const s = seededSigned(seed, key);
  let mult = baseScale * Math.exp(s * scatter);
  if (badChance > 0 && seededUnit(seed, `${key}#bad`) < badChance) {
    mult *= 0.22;
  }
  return Math.max(0.02, mult);
}

// ---- Constraint compliance helpers ----------------------------------------

/**
 * Softened MuJoCo solref/solimp strings for a weld or pin under badly-madeness.
 * Returns null when `flimsiness <= 0` so callers emit their exact nominal attributes.
 */
export function flimsyConstraintAttrs(
  flimsiness: number,
  baseTimeConst = 0.002,
): { solref: string; solimp: string } | null {
  if (!(flimsiness > 0)) return null;
  const f = Math.min(1, Math.max(0, flimsiness));
  // Time constant increases from 2 ms (stiff) up to ~28 ms (wobbly/flimsy),
  // and damping ratio drops slightly from 1.0 to 0.72 so loose joints sway.
  const tc = baseTimeConst + f * f * 0.026;
  const damp = 1.0 - f * 0.28;
  // Upper impedance drops from 0.9999 to ~0.92 so loads visibly flex the joint.
  const d0 = Math.max(0.75, 0.99 - f * 0.22);
  const dmax = Math.max(0.88, 0.9999 - f * 0.11);
  return {
    solref: `${tc.toFixed(4)} ${damp.toFixed(3)}`,
    solimp: `${d0.toFixed(3)} ${dmax.toFixed(4)} 0.002 0.5 2`,
  };
}

// ---- Quaternion helpers ---------------------------------------------------

function smallEulerQuat(rx: number, ry: number, rz: number): QuatWXYZ {
  const cx = Math.cos(rx * 0.5), sx = Math.sin(rx * 0.5);
  const cy = Math.cos(ry * 0.5), sy = Math.sin(ry * 0.5);
  const cz = Math.cos(rz * 0.5), sz = Math.sin(rz * 0.5);
  return [
    cx * cy * cz + sx * sy * sz,
    sx * cy * cz - cx * sy * sz,
    cx * sy * cz + sx * cy * sz,
    cx * cy * sz - sx * sy * cz,
  ];
}

// ---- Node-level compile-time perturbation ---------------------------------

const isFreeNode = (n: SceneNode) => (n.joints || []).some((j) => j.type === 'free');
const hasRenderableGeom = (n: SceneNode) =>
  (n.geoms || []).some((g) => g.role !== 'visual' && g.csg !== 'difference' && !g.contactClass && g.type !== 'plane');

/**
 * Deterministic per-axis size scale `[sx, sy, sz]` (Z-up body frame) for a geom
 * under badly-madeness. Shrink-biased (`[1 - f, 1.0]`) so miscut panels leave
 * realistic gaps instead of swelling through neighboring solids. Shared by
 * both the MJCF compiler and SceneLayer so warped meshes render identically.
 */
export function geomSizeScale(
  level: BadlyMadeLevel | undefined,
  seed: number,
  nodeId: string,
  geomName: string,
): [number, number, number] | null {
  const profile = badlyMadeProfileOf(level);
  if (!(profile.sizeJitterFrac > 0)) return null;
  const f = profile.sizeJitterFrac;
  const k = `${nodeId}:${geomName}`;
  const clamp = (v: number) => Math.max(0.7, Math.min(1.0, v));
  return [
    clamp(1 - seededUnit(seed, `${k}:sx`) * f),
    clamp(1 - seededUnit(seed, `${k}:sy`) * f),
    clamp(1 - seededUnit(seed, `${k}:sz`) * f),
  ];
}

function scaleTriplets(arr: number[], sx: number, sy: number, sz: number): number[] {
  const out = new Array<number>(arr.length);
  for (let i = 0; i + 2 < arr.length; i += 3) {
    out[i] = arr[i] * sx;
    out[i + 1] = arr[i + 1] * sy;
    out[i + 2] = arr[i + 2] * sz;
  }
  return out;
}

const isRigidAssemblyPart = (n: SceneNode, referenced: Set<string>): boolean =>
  !(n.joints && n.joints.length > 0)
  && !(n.children && n.children.length > 0)
  && hasRenderableGeom(n)
  && (n.geoms?.length ?? 0) <= 8
  && !n.isCurve
  && !(n.geoms || []).some((g) => g.type === 'hfield')
  && !referenced.has(n.id)
  && !referenced.has(n.name)
  && !n.cloth
  && !n.isPulleyRope
  && !n.hardwarePart?.seat
  && !n.simulation
  && !n.pourBox
  && !n.slipMold
  && !isJoinBlob(n);

function collectReferencedTargets(nodes: SceneNode[], out = new Set<string>()): Set<string> {
  for (const n of nodes || []) {
    if (n.weldTargetId) out.add(n.weldTargetId);
    if (n.connectTargetId) out.add(n.connectTargetId);
    if (n.weldLastToId) out.add(n.weldLastToId);
    if (n.children?.length) collectReferencedTargets(n.children, out);
  }
  return out;
}

function estimatePartMassKg(node: SceneNode): number {
  let total = 0;
  for (const g of node.geoms || []) {
    if (g.role === 'visual' || g.csg === 'difference' || g.contactClass) continue;
    if (typeof g.mass === 'number' && g.mass > 0) {
      total += g.mass;
    } else {
      const box = worldAabbOf(node);
      const vol = box
        ? Math.max(1e-6, (box.max[0] - box.min[0]) * (box.max[1] - box.min[1]) * (box.max[2] - box.min[2]))
        : 1e-4;
      const rho = g.density ?? node.density ?? 800;
      total += vol * rho * 0.5;
    }
  }
  return Math.max(0.02, total);
}

function aabbMidpoint(
  a: { min: [number, number, number]; max: [number, number, number] },
  b: { min: [number, number, number]; max: [number, number, number] },
): [number, number, number] {
  const clampMid = (a0: number, a1: number, b0: number, b1: number) => {
    const lo = Math.max(a0, b0), hi = Math.min(a1, b1);
    return lo <= hi ? (lo + hi) * 0.5 : (a1 < b0 ? (a1 + b0) * 0.5 : (b1 + a0) * 0.5);
  };
  return [
    clampMid(a.min[0], a.max[0], b.min[0], b.max[0]),
    clampMid(a.min[1], a.max[1], b.min[1], b.max[1]),
    clampMid(a.min[2], a.max[2], b.min[2], b.max[2]),
  ];
}

/**
 * Filter a list of rigid parts down to only those belonging to a connected
 * component of >= 2 physically touching parts (AABB gap <= 12 mm), so
 * disconnected static scenery (tables, stands, walls) is never unstuck.
 */
function touchingAssemblyParts(parts: SceneNode[], gapLimit = 0.012): SceneNode[] {
  if (parts.length < 2) return [];
  const boxes = parts.map((p) => worldAabbOf(p));
  const touched = new Uint8Array(parts.length);
  for (let i = 0; i < parts.length; i++) {
    if (!boxes[i]) continue;
    for (let j = i + 1; j < parts.length; j++) {
      if (!boxes[j]) continue;
      if (aabbGap(boxes[i]!, boxes[j]!) <= gapLimit) {
        touched[i] = 1;
        touched[j] = 1;
      }
    }
  }
  return parts.filter((_, i) => touched[i] === 1);
}

function worldAabbOf(node: SceneNode): { min: [number, number, number]; max: [number, number, number] } | null {
  const local = buildLocalConvex(node);
  if (!local) return null;
  const p = node.pos || [0, 0, 0];
  const q = nodeLocalQuat(node);
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (const v of local.verts) {
    const r = quatRotateVec(q, v);
    const x = p[0] + r[0], y = p[1] + r[1], z = p[2] + r[2];
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
  }
  return { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] };
}

function aabbGap(
  a: { min: [number, number, number]; max: [number, number, number] },
  b: { min: [number, number, number]; max: [number, number, number] },
): number {
  const dx = Math.max(0, a.min[0] - b.max[0], b.min[0] - a.max[0]);
  const dy = Math.max(0, a.min[1] - b.max[1], b.min[1] - a.max[1]);
  const dz = Math.max(0, a.min[2] - b.max[2], b.min[2] - a.max[2]);
  return Math.hypot(dx, dy, dz);
}

/**
 * Create flimsy, breakable glue welds ONLY between physically touching parts
 * (world AABB gap <= 12 mm). Never welds distant parts across an assembly.
 */
function buildTouchingGlueWelds(
  parts: SceneNode[],
  profile: BadlyMadeProfile,
  seed: number,
  out: ImperfectGlueWeld[],
): void {
  if (profile.ungluedChance >= 1 || parts.length < 2) return;
  const boxes = parts.map((p) => worldAabbOf(p));
  const seen = new Set<string>();
  for (let i = 0; i < parts.length; i++) {
    const ba = boxes[i];
    if (!ba) continue;
    if (seededUnit(seed, `unglue:${parts[i].id}`) < profile.ungluedChance) continue;
    // Find nearest physically touching neighbor
    let bestJ = -1;
    let bestGap = 0.012;
    for (let j = 0; j < parts.length; j++) {
      if (i === j || !boxes[j]) continue;
      const g = aabbGap(ba, boxes[j]!);
      if (g < bestGap) {
        bestGap = g;
        bestJ = j;
      }
    }
    if (bestJ < 0) continue;
    const aId = parts[i].id, bId = parts[bestJ].id;
    const key = aId < bId ? `${aId}\u0000${bId}` : `${bId}\u0000${aId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const mult = strengthMultiplier(profile.jointStrengthScale, profile.strengthScatter, seed, `glue:${key}`, profile.badJointChance);
    const minMass = Math.min(estimatePartMassKg(parts[i]), estimatePartMassKg(parts[bestJ]));
    const weightN = minMass * 9.81;
    out.push({
      bodyAId: aId,
      bodyBId: bId,
      anchorWorld: aabbMidpoint(ba, boxes[bestJ]!),
      forceN: Math.max(0.3, weightN * 3.5 * mult),
      torqueNm: Math.max(0.02, weightN * 0.12 * mult),
    });
  }
}

/**
 * Promote rigidly-parented parts of multi-part static assemblies (both nested
 * children like Birdhouse panels AND top-level touching assemblies like
 * Geodesic Dome's PVC pipes + hubs) to free bodies so they can come unglued
 * and collapse on Run under Sloppy / Poorly Handmade.
 *
 * Disconnected static scenery (e.g. bridge abutment tables, standalone walls),
 * static frames with children, and weld/pin targets are never unstuck.
 */
function unstickRigidAssemblies(nodes: SceneNode[], profile: BadlyMadeProfile, seed: number): ImperfectGlueWeld[] {
  const glueWelds: ImperfectGlueWeld[] = [];
  if (!profile.unstickRigidParts) return glueWelds;
  const referenced = collectReferencedTargets(nodes);
  const promoted: SceneNode[] = [];

  // 1. Top-level touching static assemblies (e.g. Geodesic Dome struts + hubs)
  const topRigid = touchingAssemblyParts(nodes.filter((n) => isRigidAssemblyPart(n, referenced)));
  if (topRigid.length >= 2) {
    for (const part of topRigid) {
      part.joints = [{ name: `${part.id}_imperfect_free`, type: 'free' }];
    }
    buildTouchingGlueWelds(topRigid, profile, seed, glueWelds);
  }

  // 2. Nested static multi-part assemblies (e.g. Birdhouse panels under birdhouse_root)
  const walk = (list: SceneNode[], parentPos: [number, number, number], parentQuat: QuatWXYZ, parentStatic: boolean) => {
    for (const node of list) {
      if (node.isPulleyRope || node.cloth) continue;
      const localPos = node.pos || [0, 0, 0];
      const worldPosArr = quatRotateVec(parentQuat, localPos);
      const worldPos: [number, number, number] = [
        parentPos[0] + worldPosArr[0],
        parentPos[1] + worldPosArr[1],
        parentPos[2] + worldPosArr[2],
      ];
      const worldQuat = quatMultiply(parentQuat, nodeLocalQuat(node));
      const isStatic = parentStatic && !(node.joints && node.joints.length > 0);

      if (isStatic && node.children && node.children.length >= 2) {
        const rigidChildren = node.children.filter((c) => isRigidAssemblyPart(c, referenced));
        if (rigidChildren.length >= 2) {
          const rigidSet = new Set(rigidChildren);
          node.children = node.children.filter((c) => !rigidSet.has(c));

          for (const child of rigidChildren) {
            const cLocal = child.pos || [0, 0, 0];
            const cOff = quatRotateVec(worldQuat, cLocal);
            child.pos = [worldPos[0] + cOff[0], worldPos[1] + cOff[1], worldPos[2] + cOff[2]];
            const cq = quatMultiply(worldQuat, nodeLocalQuat(child));
            child.quat = [cq[0], cq[1], cq[2], cq[3]];
            delete child.euler;
            child.joints = [{ name: `${child.id}_imperfect_free`, type: 'free' }];
            promoted.push(child);
          }
          buildTouchingGlueWelds(rigidChildren, profile, seed, glueWelds);
        }
      }

      if (node.children?.length) {
        walk(node.children, worldPos, worldQuat, isStatic);
      }
    }
  };

  walk(nodes, [0, 0, 0], [1, 0, 0, 0], true);
  if (promoted.length) nodes.push(...promoted);
  return glueWelds;
}

/**
 * Perturb primitive sizes, mesh panel dimensions, masses, joint friction/axes,
 * and part/member strengths on the compiler's cloned node tree BEFORE
 * `buildBreakModel` runs. Also promotes poorly glued static multi-part
 * assemblies (like the Birdhouse panels) to free bodies when `unstickRigidParts`
 * is active.
 */
export function applyImperfectionBeforeBreak(
  nodes: SceneNode[],
  level: BadlyMadeLevel | undefined,
  seed = 1,
): ImperfectGlueWeld[] {
  const profile = badlyMadeProfileOf(level);
  if (profile.id === 'off') return [];

  const hasBlobs = anyNode(nodes, isJoinBlob);
  // Snapshot pairs that are already intentionally overlapping in the nominal
  // scene (before unsticking or jittering) so we never push apart parts that
  // were authored nested, while strictly resolving any NEW solid-solid overlap.
  const nominalOverlaps = hasBlobs ? null : collectNominalOverlaps(nodes);

  // First unstick poorly glued static multi-part assemblies so their panels
  // receive free joints, pose crookedness, and size mismatch cleanly.
  const glueWelds = unstickRigidAssemblies(nodes, profile, seed);
  // Snapshot post-unstick nominal poses so resolveImperfectOverlaps can revert
  // any body trapped in a tight slot (like a pachinko lane) instead of leaving
  // it penetrating a wall.
  const nominalPoses = new Map<string, { pos?: number[]; quat?: number[]; euler?: number[] }>();
  const snapPoses = (list: SceneNode[]) => {
    for (const n of list) {
      nominalPoses.set(n.id, {
        ...(n.pos ? { pos: [...n.pos] } : {}),
        ...(n.quat ? { quat: [...n.quat] } : {}),
        ...(n.euler ? { euler: [...n.euler] } : {}),
      });
      if (n.children?.length) snapPoses(n.children);
    }
  };
  if (nominalOverlaps) snapPoses(nodes);
  const degToRad = Math.PI / 180;
  const fallbackStrength: LoadStrength = deformMaterial('softwood')!.strength;

  const walk = (list: SceneNode[]) => {
    for (const node of list) {
      if (node.isPulleyRope || node.cloth) {
        if (node.children?.length) walk(node.children);
        continue;
      }
      const nid = node.id || node.name || 'body';

      // 1. Part dimensional tolerance (primitives AND meshes) & mass/density scatter
      if (node.geoms?.length && !isJoinBlob(node)) {
        for (let gi = 0; gi < node.geoms.length; gi++) {
          const g = node.geoms[gi];
          if (g.role === 'visual' || g.contactClass || g.type === 'plane') continue;
          const gName = g.name || `g${gi}`;
          const scale = geomSizeScale(level, seed, nid, gName);

          if (scale) {
            if (g.size?.length && isPrimitiveGeom(g)) {
              g.size = g.size.map((s, axis) => {
                if (!(s > 0)) return s;
                return Math.max(s * 0.5, s * scale[axis % 3]);
              });
              if (g.fromto && g.fromto.length === 6) {
                const [x0, y0, z0, x1, y1, z1] = g.fromto;
                const mx = (x0 + x1) * 0.5, my = (y0 + y1) * 0.5, mz = (z0 + z1) * 0.5;
                const sl = scale[2];
                g.fromto = [
                  mx + (x0 - mx) * sl, my + (y0 - my) * sl, mz + (z0 - mz) * sl,
                  mx + (x1 - mx) * sl, my + (y1 - my) * sl, mz + (z1 - mz) * sl,
                ];
              }
            } else if (g.type === 'mesh') {
              // `vertices` are Three.js Y-up [x, z, -y] -> scale by [sx, sz, sy];
              // `renderVertices` / `colliderVertices` are MuJoCo Z-up [x, y, z] -> [sx, sy, sz].
              if (g.vertices?.length) g.vertices = scaleTriplets(g.vertices, scale[0], scale[2], scale[1]);
              if (g.renderVertices?.length) g.renderVertices = scaleTriplets(g.renderVertices, scale[0], scale[1], scale[2]);
              if (g.colliderVertices?.length) g.colliderVertices = scaleTriplets(g.colliderVertices, scale[0], scale[1], scale[2]);
            }
          }

          if (profile.massJitterFrac > 0) {
            const mf = Math.max(0.5, 1 + seededSigned(seed, `${nid}:${gName}:mass`) * profile.massJitterFrac);
            if (typeof g.mass === 'number' && g.mass > 0) g.mass *= mf;
            else if (typeof g.density === 'number' && g.density > 0) g.density *= mf;
          }
        }
      }

      // 2. Implicit slender-member failure + loadStrength scatter
      if (isFreeNode(node) && !isJoinBlob(node)) {
        if (!node.loadStrength && profile.implicitMemberFailure && memberShape(node)) {
          const mat = node.deformMaterial ? deformMaterial(node.deformMaterial) : undefined;
          node.loadStrength = { ...(mat?.strength ?? fallbackStrength) };
        }
        if (node.loadStrength) {
          const mult = strengthMultiplier(
            profile.partStrengthScale,
            profile.strengthScatter,
            seed,
            `${nid}:member`,
          );
          node.loadStrength = {
            ...node.loadStrength,
            flexuralMPa: node.loadStrength.flexuralMPa * mult,
            tensileMPa: node.loadStrength.tensileMPa * mult,
            modulusGPa: node.loadStrength.modulusGPa * Math.max(0.2, Math.sqrt(mult)),
          };
        }
      }

      // 3. Joint friction, damping, axis tilt, and crumple torque scatter
      if (node.joints?.length) {
        for (let ji = 0; ji < node.joints.length; ji++) {
          const j: SceneJoint = node.joints[ji];
          if (j.type === 'free') continue;
          const jkey = `${nid}:j${ji}`;
          if (profile.jointFrictionScatter > 0) {
            const ff = Math.max(0.2, 1 + seededSigned(seed, `${jkey}:fric`) * profile.jointFrictionScatter);
            if (typeof j.frictionloss === 'number' && j.frictionloss > 0) j.frictionloss *= ff;
            if (typeof j.damping === 'number' && j.damping > 0) j.damping *= ff;
          }
          if (profile.angleJitterDeg > 0 && j.axis && j.axis.length === 3 && (j.type === 'hinge' || j.type === 'slide')) {
            // Keep axle/slide axis misalignment realistic (<= 0.5 deg) so tight
            // rotors/pistons wobble slightly instead of slamming into housings.
            const aRad = Math.min(0.5, profile.angleJitterDeg * 0.08) * degToRad;
            const ax = j.axis[0] + seededSigned(seed, `${jkey}:ax0`) * aRad;
            const ay = j.axis[1] + seededSigned(seed, `${jkey}:ax1`) * aRad;
            const az = j.axis[2] + seededSigned(seed, `${jkey}:ax2`) * aRad;
            const len = Math.hypot(ax, ay, az);
            if (len > 1e-6) j.axis = [ax / len, ay / len, az / len];
          }
          if (typeof j.crumpleTorqueNm === 'number' && j.crumpleTorqueNm > 0) {
            j.crumpleTorqueNm *= strengthMultiplier(profile.jointStrengthScale, profile.strengthScatter, seed, `${jkey}:crumple`);
          }
        }
      }

      // 4. Assembly misalignment ("trembly hands") on free bodies (including
      // unstuck Birdhouse/Dome parts under Sloppy / Poorly Handmade). Static
      // scenery/stands/cabinets stay anchored so they never swing into hinged
      // mechanisms; under Workshop / Hand-Built, only simple static children
      // inside a multi-part static assembly get gentle alignment tolerance.
      const isStaticAssemblyChild =
        !(node.joints && node.joints.length > 0)
        && !profile.unstickRigidParts
        && !node.isCurve
        && !(node.children && node.children.length > 0)
        && (node.geoms?.length ?? 0) <= 8
        && !(node.geoms || []).some((g) => g.type === 'hfield')
        && hasRenderableGeom(node)
        && list.length >= 2
        && list.filter((s) => !(s.joints && s.joints.length > 0) && hasRenderableGeom(s)).length >= 2;
      if (
        !hasBlobs
        && (isFreeNode(node) || isStaticAssemblyChild)
        && (profile.posJitterM > 0 || profile.angleJitterDeg > 0)
      ) {
        perturbNodePose(node, nid, profile.posJitterM, profile.angleJitterDeg, seed);
      }

      if (node.children?.length) walk(node.children);
    }
  };
  walk(nodes);

  // Separate any newly intersecting solids so panels never clip through each
  // other (and keep every body above the floor plane z >= 0).
  if (nominalOverlaps) {
    resolveImperfectOverlaps(nodes, nominalOverlaps, nominalPoses);
  }
  return glueWelds;
}

/**
 * Apply crooked-hand pose jitter to blob-connected frames AFTER `buildBreakModel`
 * has resolved which rods sit in which blobs. This keeps the graph's topology
 * intact while starting the assembly visibly crooked & pre-stressed.
 */
export function applyImperfectionAfterBreak(
  nodes: SceneNode[],
  level: BadlyMadeLevel | undefined,
  seed = 1,
): void {
  const profile = badlyMadeProfileOf(level);
  if (profile.id === 'off') return;
  if (!anyNode(nodes, isJoinBlob)) return;
  if (profile.posJitterM <= 0 && profile.angleJitterDeg <= 0) return;

  // Apply gentle crookedness to join blobs and free non-half bodies so towers
  // start visibly out-of-plumb (like real shaky hands building with putty).
  // Keep split member halves (`id` and `id~2`) paired with identical deltas so
  // their mid-span weld starts aligned.
  const byId = new Map<string, SceneNode>(nodes.map((n) => [n.id, n]));
  for (const node of nodes) {
    if (node.id.endsWith('~2')) continue;
    if (!isFreeNode(node)) continue;
    const nid = node.id || node.name || 'body';
    const posScale = isJoinBlob(node) ? 0.45 : 0.35;
    const angScale = isJoinBlob(node) ? 0.5 : 0.7;
    const half = byId.get(`${node.id}~2`);
    // For split member halves, pivot around the combined midpoint so both halves
    // receive the EXACT same pos and quat and never shear apart at mid-span.
    const pivot = half
      ? (() => {
          const ca = bodyLocalCentroid(node);
          const cb = bodyLocalCentroid(half);
          return [(ca[0] + cb[0]) * 0.5, (ca[1] + cb[1]) * 0.5, (ca[2] + cb[2]) * 0.5] as [number, number, number];
        })()
      : undefined;
    perturbNodePose(node, nid, profile.posJitterM * posScale, profile.angleJitterDeg * angScale, seed, pivot);
    if (half) {
      half.pos = node.pos ? [...node.pos] : [0, 0, 0];
      if (node.quat) half.quat = [...node.quat];
      delete half.euler;
    }
  }
}

function perturbNodePose(
  node: SceneNode,
  key: string,
  posJitterM: number,
  angleJitterDeg: number,
  seed: number,
  pivotOverride?: [number, number, number],
) {
  const p = node.pos ? [...node.pos] : [0, 0, 0];
  if (angleJitterDeg > 0) {
    const rad = angleJitterDeg * (Math.PI / 180);
    const dq = smallEulerQuat(
      seededSigned(seed, `${key}:rx`) * rad,
      seededSigned(seed, `${key}:ry`) * rad,
      seededSigned(seed, `${key}:rz`) * rad,
    );
    const cur = nodeLocalQuat(node);
    const next = quatMultiply(cur, dq);
    // Pivot the rotation about the body's geometric centroid so parts whose
    // vertices sit far from their body origin (like sloped roof panels) tilt
    // in place instead of swinging around the world origin.
    const c = pivotOverride ?? bodyLocalCentroid(node);
    if (c[0] !== 0 || c[1] !== 0 || c[2] !== 0) {
      const oldC = quatRotateVec(cur, c);
      const newC = quatRotateVec(next, c);
      p[0] += oldC[0] - newC[0];
      p[1] += oldC[1] - newC[1];
      p[2] += oldC[2] - newC[2];
    }
    node.quat = [next[0], next[1], next[2], next[3]];
    delete node.euler;
  }
  if (posJitterM > 0) {
    // Cap position jitter relative to the body's own size (<= 15% of max extent)
    // so tiny parts like 11 mm pachinko balls aren't teleported 7 mm straight
    // through thin cabinet walls.
    const box = worldAabbOf(node);
    const maxExtent = box
      ? Math.max(box.max[0] - box.min[0], box.max[1] - box.min[1], box.max[2] - box.min[2])
      : 0.1;
    const effJitter = Math.min(posJitterM, Math.max(0.0002, maxExtent * 0.15));
    p[0] += seededSigned(seed, `${key}:px`) * effJitter;
    p[1] += seededSigned(seed, `${key}:py`) * effJitter;
    p[2] += seededSigned(seed, `${key}:pz`) * effJitter * 0.4;
  }
  node.pos = p;
}

function anyNode(nodes: SceneNode[] | undefined, pred: (n: SceneNode) => boolean): boolean {
  if (!nodes) return false;
  for (const n of nodes) {
    if (pred(n) || anyNode(n.children, pred)) return true;
  }
  return false;
}

/** Convenience helper for checking if a geom is a primitive whose size can be jittered. */
export function isPrimitiveGeom(g: SceneGeom): boolean {
  return g.type === 'box' || g.type === 'cylinder' || g.type === 'capsule' || g.type === 'sphere' || g.type === 'ellipsoid';
}

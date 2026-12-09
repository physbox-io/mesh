// ---------------------------------------------------------------------------
// Scene-Aware Early Reflections & Frequency-Dependent Source Directivity
// ---------------------------------------------------------------------------
//
// 1. Image-source first-order early reflections from the actual scene floor
//    (`z = floorZ`, defaulting to MuJoCo world ground `z = 0`) and optional
//    enclosing walls/ceiling/tabletop bounds:
//      - Delay:      tau = (d_img - d_direct) / c_air
//      - Amplitude:  relative 1/r_img path loss * surface reflectivity * scatter
//      - Absorption: surface-dependent HF lowpass + air damping along d_img
//
// 2. Frequency-dependent source directivity relative to live camera direction:
//      - `brass_bell`: strong on-axis HF beaming (up to 18 kHz on-axis, rolling
//                      off to ~2.5-4 kHz off-axis 90°-180° + moderate level drop)
//      - `dipole`:     |cos(theta)| radiation lobes + small monopole floor for
//                      strings, open bars, plates, and membranes
//      - `omni`:       isotropic default for spheres/blocks/unknown bodies
//
// 3. `inferSourceDirectivityProfile(node, dataMirror, modelMirror)` extracts
//    the body's directivity class and live world radiation axis from `SceneNode`
//    geometry/tags and `DataMirror.xmat`.
// ---------------------------------------------------------------------------

import type { SceneGeom, SceneNode } from '../../types/scene';

export const SPEED_OF_SOUND_AIR_MPS = 343.0;
export const DIRECTIVITY_MAX_HZ = 18000;
export const EARLY_REFLECTION_MAX_DELAY_SEC = 0.12;

export type SourceDirectivityKind = 'omni' | 'brass_bell' | 'dipole';

export type RoomSurfaceMaterial = 'floor' | 'wood' | 'concrete' | 'carpet' | 'glass' | 'metal';

export interface SourceDirectivityProfile {
  /** Radiation directivity class. */
  kind: SourceDirectivityKind;
  /** Unit radiation axis or vibration normal in MuJoCo Z-up world coordinates `[x, y, z]`. */
  worldAxis: [number, number, number];
  /** Optional beaming sharpness multiplier for `brass_bell` (default 1.0). */
  beamingFactor?: number;
  /** Optional monopole radiation floor for `dipole` in [0.05, 0.65] (default 0.24). */
  monopoleFloor?: number;
}

export interface RoomEnclosureBounds {
  /** Floor plane height in MuJoCo Z (m). Defaults to `0`. */
  floorZ?: number;
  /** Optional ceiling plane height in MuJoCo Z (m). */
  ceilingZ?: number;
  /** Optional enclosing wall X bounds in MuJoCo world coordinates (m). */
  minX?: number;
  maxX?: number;
  /** Optional enclosing wall Y bounds in MuJoCo world coordinates (m). */
  minY?: number;
  maxY?: number;
  /** Floor/wall surface material preset (default `'floor'`). */
  surface?: RoomSurfaceMaterial;
  /** Explicit amplitude absorption in `[0, 1]` (overrides `surface` reflectivity when finite). */
  absorption?: number;
}

export interface EarlyReflectionResult {
  /** First-order image-source delay relative to direct path: `(d_img - d_direct) / 343` (s). */
  earlyDelaySec: number;
  /** Relative linear reflection amplitude in `[0, 0.78]` (0 when occluded or invalid). */
  earlyGain: number;
  /** Surface-damped reflection lowpass cutoff (Hz). */
  earlyLowpassHz: number;
  /** Reflecting surface that produced this early tap. */
  surface: 'floor' | 'wall' | 'ceiling' | 'none';
  /** Total image-source path length in metres. */
  imageDistanceM: number;
}

export interface DirectivityResponse {
  /** Broadband directivity amplitude multiplier in `(0, 1.1]`. */
  directivityGain: number;
  /** Frequency-dependent HF beaming lowpass cutoff in Hz (up to 18000 Hz). */
  directivityLowpassHz: number;
  /** Cosine of angle between source radiation axis and source-to-camera unit vector in `[-1, 1]`. */
  cosTheta: number;
}

export interface DirectivityModelMirrorLike {
  _idMaps?: Record<string, Record<string, number> | Record<number, string> | undefined>;
}

export interface DirectivityDataMirrorLike {
  xmat?: ArrayLike<number>;
}

interface SurfaceAcousticSpec {
  reflectivity: number;
  lowpassHz: number;
}

const SURFACE_SPECS: Record<RoomSurfaceMaterial, SurfaceAcousticSpec> = {
  floor: { reflectivity: 0.72, lowpassHz: 6800 },
  wood: { reflectivity: 0.70, lowpassHz: 6200 },
  concrete: { reflectivity: 0.88, lowpassHz: 11500 },
  carpet: { reflectivity: 0.34, lowpassHz: 2600 },
  glass: { reflectivity: 0.90, lowpassHz: 13000 },
  metal: { reflectivity: 0.92, lowpassHz: 14000 },
};

const ZERO_EARLY_REFLECTION: EarlyReflectionResult = Object.freeze({
  earlyDelaySec: 0,
  earlyGain: 0,
  earlyLowpassHz: 6800,
  surface: 'none',
  imageDistanceM: 0,
});

function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return 0.5 * (lo + hi);
  return v < lo ? lo : v > hi ? hi : v;
}

function normalize3(x: number, y: number, z: number): [number, number, number] | null {
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
  const lenSq = x * x + y * y + z * z;
  if (lenSq < 1e-12) return null;
  const inv = 1 / Math.sqrt(lenSq);
  return [x * inv, y * inv, z * inv];
}

/**
 * Converts a Three.js Y-up world position `(x_t, y_t, z_t)` back into
 * MuJoCo Z-up world coordinates `(x_t, -z_t, y_t)`.
 */
export function threeWorldToMuJoCoWorld(
  threePos: ArrayLike<number>,
): [number, number, number] {
  const xt = Number(threePos[0]) || 0;
  const yt = Number(threePos[1]) || 0;
  const zt = Number(threePos[2]) || 0;
  return [xt, -zt, yt];
}

function rotateVecByQuat(
  v: [number, number, number],
  quat: ArrayLike<number>,
): [number, number, number] {
  const w = Number(quat[0]) || 0;
  const qx = Number(quat[1]) || 0;
  const qy = Number(quat[2]) || 0;
  const qz = Number(quat[3]) || 0;
  const [vx, vy, vz] = v;
  // t = 2 * cross(q.xyz, v)
  const tx = 2 * (qy * vz - qz * vy);
  const ty = 2 * (qz * vx - qx * vz);
  const tz = 2 * (qx * vy - qy * vx);
  return [
    vx + w * tx + (qy * tz - qz * ty),
    vy + w * ty + (qz * tx - qx * tz),
    vz + w * tz + (qx * ty - qy * tx),
  ];
}

function rotateVecByEulerDeg(
  v: [number, number, number],
  eulerDeg: ArrayLike<number>,
): [number, number, number] {
  const deg2rad = Math.PI / 180;
  const rx = (Number(eulerDeg[0]) || 0) * deg2rad;
  const ry = (Number(eulerDeg[1]) || 0) * deg2rad;
  const rz = (Number(eulerDeg[2]) || 0) * deg2rad;
  const cx = Math.cos(rx), sx = Math.sin(rx);
  const cy = Math.cos(ry), sy = Math.sin(ry);
  const cz = Math.cos(rz), sz = Math.sin(rz);

  // Intrinsic XYZ rotation (MuJoCo default euler sequence)
  const y1 = cx * v[1] - sx * v[2];
  const z1 = sx * v[1] + cx * v[2];
  const x1 = v[0];

  const x2 = cy * x1 + sy * z1;
  const z2 = -sy * x1 + cy * z1;
  const y2 = y1;

  return [
    cz * x2 - sz * y2,
    sz * x2 + cz * y2,
    z2,
  ];
}

function rotateByGeomTransform(
  v: [number, number, number],
  geom?: SceneGeom | null,
): [number, number, number] {
  if (!geom) return v;
  if (geom.quat && geom.quat.length === 4) {
    return rotateVecByQuat(v, geom.quat);
  }
  if (geom.euler && geom.euler.length === 3) {
    return rotateVecByEulerDeg(v, geom.euler);
  }
  return v;
}

/**
 * Computes the strongest first-order image-source early reflection from the
 * scene floor (`z = floorZ`) and any optional enclosing walls/ceiling bounds.
 *
 * All coordinates are in MuJoCo Z-up world space `[x, y, z]` (metres).
 */
export function computeEarlyReflection(
  sourcePosMj: ArrayLike<number> | null | undefined,
  cameraPosMj: ArrayLike<number> | null | undefined,
  bounds?: RoomEnclosureBounds | null,
): EarlyReflectionResult {
  if (!sourcePosMj || sourcePosMj.length < 3 || !cameraPosMj || cameraPosMj.length < 3) {
    return ZERO_EARLY_REFLECTION;
  }
  const sx = Number(sourcePosMj[0]);
  const sy = Number(sourcePosMj[1]);
  const sz = Number(sourcePosMj[2]);
  const cx = Number(cameraPosMj[0]);
  const cy = Number(cameraPosMj[1]);
  const cz = Number(cameraPosMj[2]);
  if (
    !Number.isFinite(sx) || !Number.isFinite(sy) || !Number.isFinite(sz) ||
    !Number.isFinite(cx) || !Number.isFinite(cy) || !Number.isFinite(cz)
  ) {
    return ZERO_EARLY_REFLECTION;
  }

  const dDirect = Math.hypot(cx - sx, cy - sy, cz - sz);
  if (dDirect < 1e-4) return ZERO_EARLY_REFLECTION;

  const surfaceKey: RoomSurfaceMaterial = bounds?.surface ?? 'floor';
  const spec = SURFACE_SPECS[surfaceKey] ?? SURFACE_SPECS.floor;
  const reflectivity =
    bounds?.absorption !== undefined && Number.isFinite(bounds.absorption)
      ? clamp(1 - bounds.absorption, 0, 0.96)
      : spec.reflectivity;
  if (reflectivity <= 1e-4) return ZERO_EARLY_REFLECTION;

  const floorZ = bounds?.floorZ !== undefined && Number.isFinite(bounds.floorZ) ? bounds.floorZ : 0;

  let best: EarlyReflectionResult = ZERO_EARLY_REFLECTION;

  const evaluatePlane = (
    imgX: number,
    imgY: number,
    imgZ: number,
    surface: 'floor' | 'wall' | 'ceiling',
    clearDist: number,
  ) => {
    if (clearDist <= 0) return;
    const dImg = Math.hypot(cx - imgX, cy - imgY, cz - imgZ);
    if (!Number.isFinite(dImg) || dImg <= dDirect + 1e-6) return;

    const deltaDist = dImg - dDirect;
    const delaySec = clamp(deltaDist / SPEED_OF_SOUND_AIR_MPS, 0, EARLY_REFLECTION_MAX_DELAY_SEC);

    // Relative 1/r_img path attenuation vs direct path, plus air/surface scatter loss
    const geometricRatio = clamp(dDirect / dImg, 0, 1);
    const airScatter = 1 / (1 + 0.08 * dImg);
    // Smoothly taper if source sits literally embedded inside the surface (< 3 mm)
    const clearanceFade = Math.min(1, clearDist / 0.003);
    const gain = clamp(geometricRatio * reflectivity * airScatter * clearanceFade, 0, 0.78);
    const lowpassHz = Math.round(clamp(spec.lowpassHz / (1 + 0.14 * dImg), 900, 16000) * 10) / 10;

    if (gain > best.earlyGain) {
      best = {
        earlyDelaySec: Math.round(delaySec * 1e6) / 1e6,
        earlyGain: Math.round(gain * 10000) / 10000,
        earlyLowpassHz: lowpassHz,
        surface,
        imageDistanceM: Math.round(dImg * 10000) / 10000,
      };
    }
  };

  // Primary floor plane (z = floorZ): both source and listener must be above the floor
  if (sz > floorZ && cz > floorZ) {
    evaluatePlane(sx, sy, 2 * floorZ - sz, 'floor', Math.min(sz - floorZ, cz - floorZ));
  }

  // Optional ceiling plane
  if (bounds?.ceilingZ !== undefined && Number.isFinite(bounds.ceilingZ)) {
    const ceilZ = bounds.ceilingZ;
    if (sz < ceilZ && cz < ceilZ) {
      evaluatePlane(sx, sy, 2 * ceilZ - sz, 'ceiling', Math.min(ceilZ - sz, ceilZ - cz));
    }
  }

  // Optional enclosing walls
  if (bounds?.minX !== undefined && Number.isFinite(bounds.minX) && sx > bounds.minX && cx > bounds.minX) {
    evaluatePlane(2 * bounds.minX - sx, sy, sz, 'wall', Math.min(sx - bounds.minX, cx - bounds.minX));
  }
  if (bounds?.maxX !== undefined && Number.isFinite(bounds.maxX) && sx < bounds.maxX && cx < bounds.maxX) {
    evaluatePlane(2 * bounds.maxX - sx, sy, sz, 'wall', Math.min(bounds.maxX - sx, bounds.maxX - cx));
  }
  if (bounds?.minY !== undefined && Number.isFinite(bounds.minY) && sy > bounds.minY && cy > bounds.minY) {
    evaluatePlane(sx, 2 * bounds.minY - sy, sz, 'wall', Math.min(sy - bounds.minY, cy - bounds.minY));
  }
  if (bounds?.maxY !== undefined && Number.isFinite(bounds.maxY) && sy < bounds.maxY && cy < bounds.maxY) {
    evaluatePlane(sx, 2 * bounds.maxY - sy, sz, 'wall', Math.min(bounds.maxY - sy, bounds.maxY - cy));
  }

  return best;
}

/**
 * Evaluates frequency-dependent source directivity given the live camera position
 * and the source's radiation axis/profile (all in MuJoCo Z-up coordinates).
 */
export function computeSourceDirectivity(
  sourcePosMj: ArrayLike<number> | null | undefined,
  cameraPosMj: ArrayLike<number> | null | undefined,
  profile?: SourceDirectivityProfile | null,
): DirectivityResponse {
  if (!profile || profile.kind === 'omni' || !sourcePosMj || !cameraPosMj) {
    return {
      directivityGain: 1.0,
      directivityLowpassHz: DIRECTIVITY_MAX_HZ,
      cosTheta: 1.0,
    };
  }

  const sx = Number(sourcePosMj[0]);
  const sy = Number(sourcePosMj[1]);
  const sz = Number(sourcePosMj[2]);
  const cx = Number(cameraPosMj[0]);
  const cy = Number(cameraPosMj[1]);
  const cz = Number(cameraPosMj[2]);
  if (
    !Number.isFinite(sx) || !Number.isFinite(sy) || !Number.isFinite(sz) ||
    !Number.isFinite(cx) || !Number.isFinite(cy) || !Number.isFinite(cz)
  ) {
    return { directivityGain: 1.0, directivityLowpassHz: DIRECTIVITY_MAX_HZ, cosTheta: 1.0 };
  }

  const viewDir = normalize3(cx - sx, cy - sy, cz - sz);
  const axisDir = normalize3(profile.worldAxis[0], profile.worldAxis[1], profile.worldAxis[2]);
  if (!viewDir || !axisDir) {
    return { directivityGain: 1.0, directivityLowpassHz: DIRECTIVITY_MAX_HZ, cosTheta: 1.0 };
  }

  const cosTheta = clamp(
    viewDir[0] * axisDir[0] + viewDir[1] * axisDir[1] + viewDir[2] * axisDir[2],
    -1,
    1,
  );

  if (profile.kind === 'brass_bell') {
    const beaming = clamp(profile.beamingFactor ?? 1.0, 0.5, 2.0);
    // u = 0 on-axis (0°), 0.5 at 90°, 1.0 behind bell (180°)
    const u = 0.5 * (1 - cosTheta);
    const w = clamp(Math.pow(u, 0.38) * beaming, 0, 1);
    const minLpHz = 2500;
    const lpHz = DIRECTIVITY_MAX_HZ * Math.pow(minLpHz / DIRECTIVITY_MAX_HZ, w);
    const levelFactor = 0.52 + 0.48 * Math.pow(0.5 * (1 + cosTheta), 0.85 * beaming);
    return {
      directivityGain: Math.round(clamp(levelFactor, 0.42, 1.05) * 10000) / 10000,
      directivityLowpassHz: Math.round(clamp(lpHz, 2200, DIRECTIVITY_MAX_HZ) * 10) / 10,
      cosTheta: Math.round(cosTheta * 10000) / 10000,
    };
  }

  // `dipole`: symmetric front/back lobes along ±worldAxis with small monopole floor at 90°
  const monopoleFloor = clamp(profile.monopoleFloor ?? 0.24, 0.05, 0.65);
  const absCos = Math.abs(cosTheta);
  const gain = monopoleFloor + (1 - monopoleFloor) * absCos;
  // Edge-on acoustic short-circuiting gently softens extreme HF at 90°
  const lpHz = 8500 + (DIRECTIVITY_MAX_HZ - 8500) * absCos;
  return {
    directivityGain: Math.round(clamp(gain, 0.05, 1.05) * 10000) / 10000,
    directivityLowpassHz: Math.round(clamp(lpHz, 2200, DIRECTIVITY_MAX_HZ) * 10) / 10,
    cosTheta: Math.round(cosTheta * 10000) / 10000,
  };
}

function inferPrimaryGeomAxes(node: SceneNode): {
  longestAxis: [number, number, number];
  thinnestAxis: [number, number, number];
  isThinPlateOrBar: boolean;
} {
  const geoms = node.geoms ?? [];
  for (const g of geoms) {
    if (g.fromto && g.fromto.length === 6) {
      const span = normalize3(
        g.fromto[3] - g.fromto[0],
        g.fromto[4] - g.fromto[1],
        g.fromto[5] - g.fromto[2],
      );
      if (span) {
        // Choose a deterministic perpendicular normal
        const upDot = Math.abs(span[2]);
        const ref: [number, number, number] = upDot < 0.9 ? [0, 0, 1] : [0, -1, 0];
        const dot = ref[0] * span[0] + ref[1] * span[1] + ref[2] * span[2];
        const perp = normalize3(
          ref[0] - dot * span[0],
          ref[1] - dot * span[1],
          ref[2] - dot * span[2],
        ) ?? [0, 0, 1];
        return { longestAxis: span, thinnestAxis: perp, isThinPlateOrBar: false };
      }
    }
    if (g.type === 'box' && g.size && g.size.length >= 3) {
      const sx = Math.abs(g.size[0] || 0);
      const sy = Math.abs(g.size[1] || 0);
      const sz = Math.abs(g.size[2] || 0);
      const dims: { val: number; axis: [number, number, number] }[] = [
        { val: sx, axis: [1, 0, 0] },
        { val: sy, axis: [0, 1, 0] },
        { val: sz, axis: [0, 0, 1] },
      ];
      dims.sort((a, b) => a.val - b.val);
      const isThin = dims[1].val > 1e-6 && dims[0].val < 0.45 * dims[1].val;
      const thinAxis = normalize3(...rotateByGeomTransform(dims[0].axis, g)) ?? dims[0].axis;
      const longAxis = normalize3(...rotateByGeomTransform(dims[2].axis, g)) ?? dims[2].axis;
      return { longestAxis: longAxis, thinnestAxis: thinAxis, isThinPlateOrBar: isThin };
    }
    if ((g.type === 'cylinder' || g.type === 'capsule') && g.size && g.size.length >= 2) {
      const radius = Math.abs(g.size[0] || 0);
      const halfH = Math.abs(g.size[1] || 0);
      const cylAxis = normalize3(...rotateByGeomTransform([0, 0, 1], g)) ?? [0, 0, 1];
      const isFlatDisc = g.type === 'cylinder' && radius > 1e-6 && halfH < 0.35 * radius;
      return {
        longestAxis: cylAxis,
        thinnestAxis: cylAxis,
        isThinPlateOrBar: isFlatDisc,
      };
    }
  }
  return {
    longestAxis: [0, 0, 1],
    thinnestAxis: [0, 0, 1],
    isThinPlateOrBar: false,
  };
}

function transformLocalAxisToWorld(
  localAxis: [number, number, number],
  node: SceneNode,
  dataMirror?: DirectivityDataMirrorLike | null,
  modelMirror?: DirectivityModelMirrorLike | null,
): [number, number, number] {
  const bodyMap = modelMirror?._idMaps?.body as Record<string, number> | undefined;
  const bId = bodyMap?.[node.id];
  const xmat = dataMirror?.xmat;
  if (typeof bId === 'number' && bId >= 0 && xmat && bId * 9 + 8 < xmat.length) {
    const m = bId * 9;
    const wx = xmat[m] * localAxis[0] + xmat[m + 1] * localAxis[1] + xmat[m + 2] * localAxis[2];
    const wy = xmat[m + 3] * localAxis[0] + xmat[m + 4] * localAxis[1] + xmat[m + 5] * localAxis[2];
    const wz = xmat[m + 6] * localAxis[0] + xmat[m + 7] * localAxis[1] + xmat[m + 8] * localAxis[2];
    const norm = normalize3(wx, wy, wz);
    if (norm) return norm;
  }

  // Fallback to static SceneNode orientation when DataMirror is unavailable
  if (node.quat && node.quat.length === 4) {
    const norm = normalize3(...rotateVecByQuat(localAxis, node.quat));
    if (norm) return norm;
  } else if (node.euler && node.euler.length === 3) {
    const norm = normalize3(...rotateVecByEulerDeg(localAxis, node.euler));
    if (norm) return norm;
  }
  return normalize3(localAxis[0], localAxis[1], localAxis[2]) ?? [0, 0, 1];
}

/**
 * Infers a `SceneNode`'s acoustic directivity class (`brass_bell` | `dipole` | `omni`)
 * and transforms its local radiation axis into live MuJoCo Z-up world coordinates
 * using `DataMirror.xmat` (falling back to static `node.quat`/`node.euler`).
 */
export function inferSourceDirectivityProfile(
  node: SceneNode | null | undefined,
  dataMirror?: DirectivityDataMirrorLike | null,
  modelMirror?: DirectivityModelMirrorLike | null,
): SourceDirectivityProfile {
  if (!node) {
    return { kind: 'omni', worldAxis: [0, 0, 1] };
  }

  const axes = inferPrimaryGeomAxes(node);

  // 1. Wind & Brass instruments: directional bell/bore beaming
  if (node.windInstrument) {
    const isBrass = node.windInstrument.exciter === 'brass_lip';
    const worldAxis = transformLocalAxisToWorld(axes.longestAxis, node, dataMirror, modelMirror);
    return {
      kind: 'brass_bell',
      worldAxis,
      beamingFactor: isBrass ? 1.15 : 0.85,
    };
  }

  // 2. Taut musical strings: dipole vibration perpendicular to string span
  if (node.acousticString) {
    const span = axes.longestAxis;
    const upDot = Math.abs(span[2]);
    const ref: [number, number, number] = upDot < 0.9 ? [0, 0, 1] : [0, -1, 0];
    const dot = ref[0] * span[0] + ref[1] * span[1] + ref[2] * span[2];
    const localNormal = normalize3(
      ref[0] - dot * span[0],
      ref[1] - dot * span[1],
      ref[2] - dot * span[2],
    ) ?? [0, 0, 1];
    const worldAxis = transformLocalAxisToWorld(localNormal, node, dataMirror, modelMirror);
    return {
      kind: 'dipole',
      worldAxis,
      monopoleFloor: 0.26,
    };
  }

  // 3. Membranes / drumheads & nonlinear cymbals/gongs: dipole along surface normal
  if (node.acousticMembrane || node.nonlinearPlate) {
    const worldAxis = transformLocalAxisToWorld(axes.thinnestAxis, node, dataMirror, modelMirror);
    return {
      kind: 'dipole',
      worldAxis,
      monopoleFloor: node.nonlinearPlate ? 0.28 : 0.22,
    };
  }

  // 4. Open bars & thin flat plates (marimba, vibraphone, xylophone, flat discs)
  if (axes.isThinPlateOrBar) {
    const worldAxis = transformLocalAxisToWorld(axes.thinnestAxis, node, dataMirror, modelMirror);
    return {
      kind: 'dipole',
      worldAxis,
      monopoleFloor: 0.24,
    };
  }

  // 5. Default: omnidirectional
  return {
    kind: 'omni',
    worldAxis: [0, 0, 1],
  };
}

/**
 * Scans top-level scene nodes for an explicit floor `plane` geom height,
 * falling back to MuJoCo's standard world ground plane `z = 0`.
 */
export function inferSceneFloorZ(nodes?: SceneNode[] | null): number {
  if (!nodes || nodes.length === 0) return 0;
  let foundPlane = false;
  let minPlaneZ = Infinity;
  for (const n of nodes) {
    const nodeZ = n.pos && Number.isFinite(n.pos[2]) ? n.pos[2] : 0;
    for (const g of n.geoms ?? []) {
      if (g.type === 'plane') {
        const gz = g.pos && Number.isFinite(g.pos[2]) ? g.pos[2] : 0;
        const z = nodeZ + gz;
        if (z < minPlaneZ) {
          minPlaneZ = z;
          foundPlane = true;
        }
      }
    }
  }
  return foundPlane && Number.isFinite(minPlaneZ) ? minPlaneZ : 0;
}

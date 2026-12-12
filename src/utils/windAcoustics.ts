// ---------------------------------------------------------------------------
// 3D Cross-Section Slicer & 1D Conical Transfer-Matrix Bore Acoustics (TMM)
// ---------------------------------------------------------------------------
//
// 1. Slices ANY 3D body's positive primitives AND triangle meshes (`renderVertices`,
//    `faces` — straight pipes, flared bells, multi-branch folded horns, or live
//    sculpted shells) with 2D cross-section planes to extract:
//      - Unfolded 3D airway length (via Cauchy branch-loop clustering)
//      - Open polar hydraulic radius r_eff(s) (shrinks when baffles/mutes are
//        sculpted inside the bell or bore!)
//      - Topological genus g = C - (V - E + F)/2 & 2D ray-escape / C-loop breaches
//        to locate sculpted side-holes & boolean toneholes in 3D!
//
// 2. Solves the exact 1D Helmholtz wave equation via 2x2 spherical-wave conical
//    acoustic transfer matrices (Caussé et al. 1984) with Kirchhoff thermo-viscous
//    wall losses, Levine–Schwinger radiation impedance, and Keefe complex tonehole
//    shunt admittances to obtain Z_in(f), playable resonance peaks, and the actual
//    radiated harmonic spectrum H_1..H_10!
// ---------------------------------------------------------------------------

import type { SceneGeom, SceneJoint, SceneNode, WindExciterKind, WindInstrumentSpec } from '../types/scene';
import {
  cavityReferenceImpedance,
  characteristicImpedance,
  computeBranchedHornImpedance,
  computeHelmholtzCavityImpedance,
  computeReflectionIrFromImpedance,
  computeTmmReflectionIr,
  DEFAULT_REFLECTION_TAPS,
  extractImpedanceResonancePeaks,
  type BranchedHornBranch,
  type BranchedHornParams,
  type HelmholtzCavityParams,
} from './acoustics/boreReflectionIr';
import { PairMemo } from './arrayMemo';

const SPEED_OF_SOUND_WARM_AIR = 349; // m/s at ~28 °C breath temperature
const AIR_DENSITY = 1.18; // kg/m³
const DEFAULT_SAMPLE_RATE = 48000;
const MAX_WAVEGUIDE_CELLS = 1022;

function roundN(v: number, scale: number): number {
  return Math.round(v * scale) / scale;
}

const POLAR_N_RAYS = 36;
const POLAR_COS_TAB = Float64Array.from({ length: POLAR_N_RAYS }, (_, m) => Math.cos((2 * Math.PI * m) / POLAR_N_RAYS));
const POLAR_SIN_TAB = Float64Array.from({ length: POLAR_N_RAYS }, (_, m) => Math.sin((2 * Math.PI * m) / POLAR_N_RAYS));
const polarHitCountsScratch = new Uint8Array(POLAR_N_RAYS);
const polarRInsScratch = new Float64Array(POLAR_N_RAYS);

export interface ToneholeStation {
  /** Cell index along the waveguide [1 .. M-2]. */
  cellIndex: number;
  /** Axial position from mouthpiece (0..1). */
  axialFraction: number;
  /** Hole radius in mm. */
  radiusMm: number;
  /** Negative shunt scattering coefficient in [-0.85, 0] when uncovered. */
  shuntCoeff: number;
  /** Optional MuJoCo joint name whose displacement lifts the key pad off this hole. */
  keyJointName?: string;
  /** Current open fraction [0 = sealed by pad, 1 = wide open]. */
  openAmount: number;
  /** True if detected directly from 3D sculpted / boolean geometry rather than a padded key. */
  fromGeometry?: boolean;
}

export interface BoreWaveguideModel {
  nodeId: string;
  exciter: WindExciterKind;
  /** Unfolded physical bore length (m) along the 3D airway. */
  lengthM: number;
  /** Mouthpiece inner radius (m). */
  mouthRadiusM: number;
  /** Effective unobstructed bell open-end radius (m). */
  bellRadiusM: number;
  /** Number of integer Kelly–Lochbaum spatial delay cells at `sampleRate`. */
  cellCount: number;
  /** Continuous exact waveguide length in cells at `sampleRate`. */
  exactCells: number;
  /** Sample rate (Hz) used to discretize `cellCount` and `exactCells`. */
  sampleRate?: number;
  /** Junction reflection coefficients k_i = (A_i - A_{i+1}) / (A_i + A_{i+1}). */
  junctionK: number[];
  /** Bell open-end radiation cutoff frequency (Hz): f_rad = c / (2 * π * r_bell). */
  bellCutoffHz: number;
  /** Bore profile classification inferred directly from 3D geometry. */
  boreShape: 'cylindrical' | 'conical' | 'flared_horn';
  /** Toneholes from keywork, boolean cuts, or sculpted mesh breaches. */
  toneholes: ToneholeStation[];
  /** Playable resonant input-impedance peak frequencies (Hz) from the 2x2 TMM wave solver. */
  resonantModesHz: number[];
  /** Normalized peak input-impedance magnitudes |Z_in(f_n)| / Z_0 for each resonant mode. */
  modeImpedancePeaks?: number[];
  /** Sampled input-impedance magnitude curve |Z_in(f)| / Z_0 on a uniform grid [fMin..fMax]. */
  impedanceGrid?: { fMin: number; fStep: number; magNorm: number[] };
  /** Bell obstruction / mute constriction factor [0 = wide open, 1 = heavily stopped/muted]. */
  muteFactor?: number;
  /** Acoustic air-leak fraction from unpadded sculpted/cut side breaches [0..1]. */
  breachFactor?: number;
  /** Waveguide solver mode: 'kl_ladder' for 1D tubular bores, 'reflection' for non-tubular 3D cavities. */
  boreMode?: 'kl_ladder' | 'reflection';
  /** Classification of non-tubular 3D cavity when `boreMode === 'reflection'`. */
  nonTubularKind?: 'globular_cavity' | 'branched_horn' | 'sculpted_chamber';
  /** Causal, passivity-verified reflection impulse response r[n] (256-512 taps) for non-tubular 3D cavities. */
  reflectionIr?: Float32Array;
  /** Mouthpiece characteristic wave impedance Z_0 = rho * c / S_mouth (Pa*s/m^3). */
  characteristicImpedanceZ0?: number;
  /**
   * Hirschberg / Gilbert / Myers dimensionless geometric brassiness parameter B = L_eq / L_eff in [0..1].
   * Computed from the bore cross-sectional area profile S(x) for brass lip-reed bores; 0 for non-brass winds.
   */
  brassiness?: number;
  /**
   * Benade 3D tonehole-lattice & bell radiation formant cutoff frequency (Hz), derived from the 3D
   * tonehole radii, spacing, chimney wall thickness, bore radius, and bell flare (single-reed winds).
   */
  toneholeCutoffHz?: number;
  /** Radiation formant resonance Q derived from 3D bell flare ratio (bellRadiusM / neckRadiusM). */
  reedFormantQ?: number;
  /** Open-tonehole radiation weight derived from 3D tonehole-to-bore radius ratio (a / b). */
  shuntRadScale?: number;
  /** Cane-reed cantilever damping cutoff frequency (Hz) derived from the 3D reed geom (L, h). */
  reedCutoffHz?: number;
  /** Reed-slit turbulent airflow coupling derived from 3D reed width vs. mouthpiece circumference. */
  reedAirScale?: number;
  /** Brass mouthpiece cup Helmholtz brightness cutoff (Hz) derived from 3D cup volume & throat radius. */
  mouthpieceCupHz?: number;
  /** Brass lip resonance Q derived from 3D mouthpiece cup depth-to-radius geometry. */
  lipQ?: number;
  /** Flute/recorder/ocarina 3D labium/embouchure window jet transit length (m). */
  labiumLengthM?: number;
}

// ---------------------------------------------------------------------------
// 3D Orientation Helpers & Y-up -> Z-up Static Mesh Conversion
// ---------------------------------------------------------------------------

type Mat3 = [number, number, number, number, number, number, number, number, number];
const IDENTITY_MAT3: Mat3 = [1, 0, 0, 0, 1, 0, 0, 0, 1];

function hasNonIdentityRot(g: SceneGeom): boolean {
  if (g.quat && g.quat.length >= 4) {
    const w = g.quat[0] ?? 1;
    const x = g.quat[1] || 0;
    const y = g.quat[2] || 0;
    const z = g.quat[3] || 0;
    return Math.abs(Math.abs(w) - 1) > 1e-5 || Math.hypot(x, y, z) > 1e-5;
  }
  if (g.euler && g.euler.length >= 3) {
    return Math.abs(g.euler[0] || 0) > 1e-4 || Math.abs(g.euler[1] || 0) > 1e-4 || Math.abs(g.euler[2] || 0) > 1e-4;
  }
  return false;
}

/** MuJoCo rotation matrix: `quat = [w, x, y, z]` or intrinsic XYZ `euler = [rx, ry, rz]` (degrees). */
function geomRot3(g: SceneGeom): Mat3 {
  if (g.quat && g.quat.length >= 4) {
    let w = g.quat[0] ?? 1;
    let x = g.quat[1] || 0;
    let y = g.quat[2] || 0;
    let z = g.quat[3] || 0;
    const n = Math.hypot(w, x, y, z);
    if (!(n > 1e-12)) return IDENTITY_MAT3;
    w /= n; x /= n; y /= n; z /= n;
    return [
      1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y),
      2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x),
      2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y),
    ];
  }
  if (g.euler && g.euler.length >= 3) {
    const d2r = Math.PI / 180;
    const ax = (g.euler[0] || 0) * d2r;
    const ay = (g.euler[1] || 0) * d2r;
    const az = (g.euler[2] || 0) * d2r;
    const cx = Math.cos(ax), sx = Math.sin(ax);
    const cy = Math.cos(ay), sy = Math.sin(ay);
    const cz = Math.cos(az), sz = Math.sin(az);
    // R = Rx(ax) * Ry(ay) * Rz(az)
    return [
      cy * cz, -cy * sz, sy,
      sx * sy * cz + cx * sz, -sx * sy * sz + cx * cz, -sx * cy,
      -cx * sy * cz + sx * sz, cx * sy * sz + sx * cz, cx * cy,
    ];
  }
  return IDENTITY_MAT3;
}

const yupToZupCache = new WeakMap<number[], number[]>();

/** Returns Z-up mesh vertices (converting static Y-up `g.vertices` via `(x,y,z)->(x,-z,y)` when `renderVertices` is absent). */
function getMeshBaseZupVertices(g: SceneGeom): number[] | null {
  if (g.renderVertices && g.renderVertices.length >= 9) {
    return g.renderVertices;
  }
  if (g.vertices && g.vertices.length >= 9) {
    let zup = yupToZupCache.get(g.vertices);
    if (!zup) {
      const src = g.vertices;
      zup = new Array<number>(src.length);
      for (let i = 0; i + 2 < src.length; i += 3) {
        zup[i] = src[i];
        zup[i + 1] = -src[i + 2];
        zup[i + 2] = src[i + 1];
      }
      yupToZupCache.set(src, zup);
    }
    return zup;
  }
  return null;
}

const orientedVertsCache = new WeakMap<number[], Map<string, number[]>>();

function getOrientedZupVertices(g: SceneGeom): { verts: number[]; cacheable: boolean } | null {
  const base = getMeshBaseZupVertices(g);
  if (!base) return null;
  if (!hasNonIdentityRot(g)) {
    return { verts: base, cacheable: true };
  }
  const rotKey = `${g.quat ? g.quat.join(',') : ''}|${g.euler ? g.euler.join(',') : ''}`;
  let byRot = orientedVertsCache.get(base);
  let out = byRot?.get(rotKey);
  if (!out) {
    const R = geomRot3(g);
    out = new Array<number>(base.length);
    for (let i = 0; i + 2 < base.length; i += 3) {
      const x = base[i], y = base[i + 1], z = base[i + 2];
      out[i] = R[0] * x + R[1] * y + R[2] * z;
      out[i + 1] = R[3] * x + R[4] * y + R[5] * z;
      out[i + 2] = R[6] * x + R[7] * y + R[8] * z;
    }
    if (!byRot) {
      byRot = new Map();
      orientedVertsCache.set(base, byRot);
    }
    if (byRot.size >= 8) {
      const oldest = byRot.keys().next().value;
      if (oldest !== undefined) byRot.delete(oldest);
    }
    byRot.set(rotKey, out);
  }
  return { verts: out, cacheable: true };
}

// ---------------------------------------------------------------------------
// 3D Triangle Mesh Airway, Folded-Branch, Sculpted-Hole & Mute Analyzer
// ---------------------------------------------------------------------------

interface Seg2D {
  u0: number;
  v0: number;
  u1: number;
  v1: number;
  nu: number;
  nv: number;
}

interface BranchSliceInfo {
  uc: number;
  vc: number;
  rEff: number;
  rOuter: number;
  minRatio: number;
  loopCount: number;
  escapeArcRad: number;
}

interface MeshAirwayAnalysis {
  boreAxis: 0 | 1 | 2;
  minCoord: number;
  maxCoord: number;
  unfoldedLengthM: number;
  profileRadii: number[]; // length 36, ordered along unfolded airway from mouth -> bell
  sculptedHoles: { axialFraction: number; radiusM: number; wallM: number }[];
  muteFactor: number;
  genus: number;
  boundaryEdges: number;
}

const meshAnalysisCache = new PairMemo<MeshAirwayAnalysis | null>();

interface MeshTopologyInfo {
  genus: number;
  boundaryEdges: number;
  hasSideBreach: boolean;
  hasClosedTunnelBreach: boolean;
}

function computeMeshTopology(rv: number[], faces: number[]): MeshTopologyInfo {
  const nVerts = Math.floor(rv.length / 3);
  const nFaces = Math.floor(faces.length / 3);
  if (nVerts < 4 || nFaces < 4) {
    return { genus: 0, boundaryEdges: 0, hasSideBreach: false, hasClosedTunnelBreach: false };
  }

  // Weld coincident vertices within 0.05 mm
  const weldMap = new Map<string, number>();
  const vertToWeld = new Int32Array(nVerts).fill(-1);
  let weldedCount = 0;
  for (let i = 0; i < nVerts; i++) {
    const vx = rv[i * 3], vy = rv[i * 3 + 1], vz = rv[i * 3 + 2];
    if (!Number.isFinite(vx + vy + vz)) continue;
    const kx = Math.round(vx * 20000);
    const ky = Math.round(vy * 20000);
    const kz = Math.round(vz * 20000);
    const key = `${kx}:${ky}:${kz}`;
    let wid = weldMap.get(key);
    if (wid === undefined) {
      wid = weldedCount++;
      weldMap.set(key, wid);
    }
    vertToWeld[i] = wid;
  }
  if (weldedCount < 4) {
    return { genus: 0, boundaryEdges: 0, hasSideBreach: false, hasClosedTunnelBreach: false };
  }

  const parent = new Int32Array(weldedCount);
  const used = new Uint8Array(weldedCount);
  for (let i = 0; i < weldedCount; i++) parent[i] = i;
  const find = (x: number): number => {
    let r = x;
    while (parent[r] !== r) r = parent[r];
    let c = x;
    while (c !== r) {
      const nxt = parent[c];
      parent[c] = r;
      c = nxt;
    }
    return r;
  };
  const unite = (a: number, b: number) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[ra] = rb;
  };

  const edgeCounts = new Map<number, number>();
  const stride = weldedCount + 1;
  const faceFirstVert: number[] = [];

  const recordEdge = (u: number, v: number) => {
    const ek = u < v ? u * stride + v : v * stride + u;
    edgeCounts.set(ek, (edgeCounts.get(ek) ?? 0) + 1);
  };

  for (let f = 0; f < nFaces; f++) {
    const f3 = f * 3;
    const ia = faces[f3];
    const ib = faces[f3 + 1];
    const ic = faces[f3 + 2];
    if (!(ia >= 0 && ia < nVerts && ib >= 0 && ib < nVerts && ic >= 0 && ic < nVerts)) continue;
    const a = vertToWeld[ia];
    const b = vertToWeld[ib];
    const c = vertToWeld[ic];
    if (a < 0 || b < 0 || c < 0 || a === b || b === c || c === a) continue;
    faceFirstVert.push(a);
    used[a] = 1;
    used[b] = 1;
    used[c] = 1;
    unite(a, b);
    unite(b, c);
    recordEdge(a, b);
    recordEdge(b, c);
    recordEdge(c, a);
  }

  // Per-component V, E, F and connected boundary-loop count B_loops:
  // chi_c = V_c - E_c + F_c = 2 - 2*g_c - B_loops_c  =>  g_c = 1 - (chi_c + B_loops_c) / 2
  const compStats = new Map<number, { v: number; e: number; f: number; bLoops: number }>();
  const ensureComp = (root: number) => {
    let st = compStats.get(root);
    if (!st) {
      st = { v: 0, e: 0, f: 0, bLoops: 0 };
      compStats.set(root, st);
    }
    return st;
  };

  for (let i = 0; i < weldedCount; i++) {
    if (used[i]) ensureComp(find(i)).v++;
  }
  for (let i = 0; i < faceFirstVert.length; i++) {
    ensureComp(find(faceFirstVert[i])).f++;
  }

  const bndParent = new Int32Array(weldedCount);
  const bndTouch = new Uint8Array(weldedCount);
  for (let i = 0; i < weldedCount; i++) bndParent[i] = i;
  const findBnd = (x: number): number => {
    let r = x;
    while (bndParent[r] !== r) r = bndParent[r];
    let c = x;
    while (c !== r) {
      const nxt = bndParent[c];
      bndParent[c] = r;
      c = nxt;
    }
    return r;
  };

  let boundaryEdges = 0;
  for (const [ek, cnt] of edgeCounts.entries()) {
    const u = Math.floor(ek / stride);
    const v = ek - u * stride;
    ensureComp(find(u)).e++;
    if (cnt === 1) {
      boundaryEdges++;
      bndTouch[u] = 1;
      bndTouch[v] = 1;
      const ru = findBnd(u), rv2 = findBnd(v);
      if (ru !== rv2) bndParent[ru] = rv2;
    }
  }

  const seenBndLoop = new Set<number>();
  for (let i = 0; i < weldedCount; i++) {
    if (!bndTouch[i]) continue;
    const loopRoot = findBnd(i);
    if (!seenBndLoop.has(loopRoot)) {
      seenBndLoop.add(loopRoot);
      ensureComp(find(i)).bLoops++;
    }
  }

  let totalGenus = 0;
  let hasSideBreach = false;
  let hasClosedTunnelBreach = false;
  for (const st of compStats.values()) {
    const chiC = st.v - st.e + st.f;
    const gC = Math.max(0, Math.round(1 - (chiC + st.bLoops) / 2));
    totalGenus += gC;
    if (st.bLoops === 0 && gC >= 2) {
      hasSideBreach = true;
      hasClosedTunnelBreach = true;
    } else if ((gC >= 1 && st.bLoops >= 1) || st.bLoops >= 3) {
      hasSideBreach = true;
    }
  }

  return { genus: totalGenus, boundaryEdges, hasSideBreach, hasClosedTunnelBreach };
}

function analyzeBranchCluster(segs: Seg2D[], loopCount: number): BranchSliceInfo | null {
  if (segs.length < 6) return null;
  let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
  for (const s of segs) {
    if (s.u0 < minU) minU = s.u0;
    if (s.u1 < minU) minU = s.u1;
    if (s.u0 > maxU) maxU = s.u0;
    if (s.u1 > maxU) maxU = s.u1;
    if (s.v0 < minV) minV = s.v0;
    if (s.v1 < minV) minV = s.v1;
    if (s.v0 > maxV) maxV = s.v0;
    if (s.v1 > maxV) maxV = s.v1;
  }
  const spanU = maxU - minU;
  const spanV = maxV - minV;
  if (spanU < 0.0022 || spanV < 0.0022) return null;

  const boxU = 0.5 * (minU + maxU);
  const boxV = 0.5 * (minV + maxV);

  // Estimate inward airway centroid from segments whose outward solid normal points toward box center
  let sumW = 0, inU = 0, inV = 0;
  for (const s of segs) {
    const mu = 0.5 * (s.u0 + s.u1);
    const mv = 0.5 * (s.v0 + s.v1);
    const len = Math.hypot(s.u1 - s.u0, s.v1 - s.v0);
    const dotToCenter = (boxU - mu) * s.nu + (boxV - mv) * s.nv;
    // Outward solid normal on an INNER cavity wall points INTO the cavity (toward boxU, boxV => dotToCenter > 0)
    if (dotToCenter > 0) {
      inU += mu * len;
      inV += mv * len;
      sumW += len;
    }
  }
  const seedU = sumW > 1e-5 ? inU / sumW : boxU;
  const seedV = sumW > 1e-5 ? inV / sumW : boxV;

  const N_RAYS = POLAR_N_RAYS;
  const cosTab = POLAR_COS_TAB;
  const sinTab = POLAR_SIN_TAB;
  const dTheta = (2 * Math.PI) / N_RAYS;

  const evalCandidate = (cu: number, cv: number) => {
    let airRayCount = 0;
    let areaOpen = 0;
    let areaOuter = 0;
    let minRin = Infinity;
    let maxRin = 0;
    const hitCounts = polarHitCountsScratch;
    const rIns = polarRInsScratch;
    hitCounts.fill(0);
    rIns.fill(0);

    for (let m = 0; m < N_RAYS; m++) {
      const du = cosTab[m];
      const dv = sinTab[m];
      let nearestT = Infinity;
      let nearestDot = 0;
      let farthestT = 0;
      let hits = 0;

      for (let i = 0; i < segs.length; i++) {
        const s = segs[i];
        const eu = s.u1 - s.u0;
        const ev = s.v1 - s.v0;
        const denom = du * ev - dv * eu;
        if (denom > -1e-12 && denom < 1e-12) continue;
        const invDenom = 1 / denom;
        const wu = s.u0 - cu;
        const wv = s.v0 - cv;
        const t = (wu * ev - wv * eu) * invDenom;
        if (t <= 1e-5) continue;
        const uParam = (wu * dv - wv * du) * invDenom;
        if (uParam < -1e-4 || uParam > 1.0001) continue;
        hits++;
        if (t < nearestT) {
          nearestT = t;
          nearestDot = du * s.nu + dv * s.nv;
        }
        if (t > farthestT) farthestT = t;
      }

      hitCounts[m] = hits > 255 ? 255 : hits;
      if (hits > 0 && Number.isFinite(nearestT)) {
        if (nearestDot < 0) {
          airRayCount++;
          rIns[m] = nearestT;
        } else {
          rIns[m] = 0.0005;
        }
        areaOuter += 0.5 * farthestT * farthestT * dTheta;
      }
    }

    let sumHitR = 0, cntHitR = 0;
    for (let m = 0; m < N_RAYS; m++) {
      if (hitCounts[m] > 0 && rIns[m] > 0.001) {
        sumHitR += rIns[m];
        cntHitR++;
        if (rIns[m] < minRin) minRin = rIns[m];
        if (rIns[m] > maxRin) maxRin = rIns[m];
      }
    }
    const avgR = cntHitR > 0 ? sumHitR / cntHitR : 0.25 * (spanU + spanV);
    for (let m = 0; m < N_RAYS; m++) {
      const rUse = hitCounts[m] === 0 ? avgR : rIns[m];
      areaOpen += 0.5 * rUse * rUse * dTheta;
    }

    let maxEscapeRun = 0;
    let curRun = 0;
    for (let m = 0; m < N_RAYS * 2; m++) {
      if (hitCounts[m % N_RAYS] === 0) {
        curRun++;
        if (curRun > maxEscapeRun) maxEscapeRun = Math.min(N_RAYS, curRun);
      } else {
        curRun = 0;
      }
    }

    return {
      cu,
      cv,
      airRayCount,
      areaOpen,
      areaOuter: Math.max(areaOpen, areaOuter),
      minRatio: maxRin > 1e-4 && Number.isFinite(minRin) ? minRin / maxRin : 1,
      escapeArcRad: (maxEscapeRun * 2 * Math.PI) / N_RAYS,
    };
  };

  // Test seed + 3x3 interior offsets so sculpted inward wedges never trap the center inside solid brass!
  let best = evalCandidate(seedU, seedV);
  if (best.airRayCount < N_RAYS * 0.65) {
    for (const fu of [-0.24, 0, 0.24]) {
      for (const fv of [-0.24, 0, 0.24]) {
        const cand = evalCandidate(boxU + fu * spanU, boxV + fv * spanV);
        if (
          cand.airRayCount > best.airRayCount ||
          (cand.airRayCount === best.airRayCount && cand.areaOpen > best.areaOpen)
        ) {
          best = cand;
        }
      }
    }
  }

  // Must have a genuine hollow interior (not a solid rod)
  if (best.airRayCount < 5) return null;

  return {
    uc: best.cu,
    vc: best.cv,
    rEff: Math.sqrt(best.areaOpen / Math.PI),
    rOuter: Math.sqrt(best.areaOuter / Math.PI),
    minRatio: best.minRatio,
    loopCount,
    escapeArcRad: best.escapeArcRad,
  };
}

function analyzeHollowMeshAirwayLocal(rv: number[], faces: number[]): MeshAirwayAnalysis | null {
  const nVerts = Math.floor(rv.length / 3);
  if (nVerts < 4 || faces.length < 12) return null;

  const mins = [Infinity, Infinity, Infinity];
  const maxs = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i + 2 < rv.length; i += 3) {
    for (let a = 0; a < 3; a++) {
      const v = rv[i + a];
      if (!Number.isFinite(v)) continue;
      if (v < mins[a]) mins[a] = v;
      if (v > maxs[a]) maxs[a] = v;
    }
  }
  if (!Number.isFinite(mins[0])) return null;
  const spans = [maxs[0] - mins[0], maxs[1] - mins[1], maxs[2] - mins[2]];
  let boreAxis: 0 | 1 | 2 = 0;
  if (spans[1] >= spans[0] && spans[1] >= spans[2]) boreAxis = 1;
  else if (spans[2] >= spans[0] && spans[2] >= spans[1]) boreAxis = 2;

  const perpAxes = ([0, 1, 2] as const).filter((a) => a !== boreAxis);
  const axU = perpAxes[0];
  const axV = perpAxes[1];
  const minB = mins[boreAxis];
  const maxB = maxs[boreAxis];
  const spanB = Math.max(0.02, maxB - minB);

  const topo = computeMeshTopology(rv, faces);

  const N_SLICES = 36;
  const dx = spanB / N_SLICES;
  const sliceSegs: Seg2D[][] = Array.from({ length: N_SLICES }, () => []);

  const nFaces = Math.floor(faces.length / 3);
  for (let f = 0; f < nFaces; f++) {
    const f0 = faces[f * 3], f1 = faces[f * 3 + 1], f2 = faces[f * 3 + 2];
    if (!(f0 >= 0 && f0 < nVerts && f1 >= 0 && f1 < nVerts && f2 >= 0 && f2 < nVerts)) continue;
    const i0 = f0 * 3;
    const i1 = f1 * 3;
    const i2 = f2 * 3;

    const b0 = rv[i0 + boreAxis];
    const b1 = rv[i1 + boreAxis];
    const b2 = rv[i2 + boreAxis];

    const loB = Math.min(b0, b1, b2);
    const hiB = Math.max(b0, b1, b2);
    if (!(hiB - loB >= 1e-7)) continue;

    const u0 = rv[i0 + axU], v0 = rv[i0 + axV];
    const u1 = rv[i1 + axU], v1 = rv[i1 + axV];
    const u2 = rv[i2 + axU], v2 = rv[i2 + axV];

    // 3D triangle normal in (B, U, V) right-handed permutation up to sign: orient 2D normal using signed cross product
    const e1b = b1 - b0, e1u = u1 - u0, e1v = v1 - v0;
    const e2b = b2 - b0, e2u = u2 - u0, e2v = v2 - v0;
    // Note: cyclic sign of (boreAxis, axU, axV):
    // (0,1,2) => +1; (1,0,2) => -1; (2,0,1) => +1
    const handed = boreAxis === 1 ? -1 : 1;
    const nuRaw = handed * (e1v * e2b - e1b * e2v);
    const nvRaw = handed * (e1b * e2u - e1u * e2b);
    const n2Len = Math.hypot(nuRaw, nvRaw);
    if (!(n2Len >= 1e-9)) continue;
    const nu = nuRaw / n2Len;
    const nv = nvRaw / n2Len;

    const qStart = Math.max(0, Math.floor((loB - minB) / dx));
    const qEnd = Math.min(N_SLICES - 1, Math.floor((hiB - minB) / dx));

    for (let q = qStart; q <= qEnd; q++) {
      const planeB = minB + (q + 0.5) * dx;
      if (planeB <= loB || planeB >= hiB) continue;

      const pts: [number, number][] = [];
      const checkEdge = (ba: number, ua: number, va: number, bb: number, ub: number, vb: number) => {
        if ((ba < planeB && bb >= planeB) || (bb < planeB && ba >= planeB)) {
          const t = (planeB - ba) / (bb - ba);
          pts.push([ua + t * (ub - ua), va + t * (vb - va)]);
        }
      };
      checkEdge(b0, u0, v0, b1, u1, v1);
      checkEdge(b1, u1, v1, b2, u2, v2);
      checkEdge(b2, u2, v2, b0, u0, v0);
      if (pts.length >= 2) {
        sliceSegs[q].push({
          u0: pts[0][0],
          v0: pts[0][1],
          u1: pts[1][0],
          v1: pts[1][1],
          nu,
          nv,
        });
      }
    }
  }

  // Extract branch clusters per slice
  const sliceBranches: BranchSliceInfo[][] = [];
  for (let q = 0; q < N_SLICES; q++) {
    const segs = sliceSegs[q];
    if (segs.length < 6) {
      sliceBranches.push([]);
      continue;
    }

    // 1. Connect segments sharing 0.3 mm quantized endpoints into 2D loops
    const nSegs = segs.length;
    const loopParent = new Int32Array(nSegs);
    for (let i = 0; i < nSegs; i++) loopParent[i] = i;
    const findL = (x: number): number => {
      let r = x;
      while (loopParent[r] !== r) r = loopParent[r];
      let c = x;
      while (c !== r) {
        const nxt = loopParent[c];
        loopParent[c] = r;
        c = nxt;
      }
      return r;
    };
    const uniteL = (a: number, b: number) => {
      const ra = findL(a);
      const rb = findL(b);
      if (ra !== rb) loopParent[ra] = rb;
    };

    const ptMap = new Map<string, number>();
    for (let i = 0; i < nSegs; i++) {
      const s = segs[i];
      for (const [pu, pv] of [[s.u0, s.v0], [s.u1, s.v1]] as const) {
        const key = `${Math.round(pu * 6000)}:${Math.round(pv * 6000)}`;
        const prev = ptMap.get(key);
        if (prev !== undefined) uniteL(i, prev);
        else ptMap.set(key, i);
      }
    }

    const loopsMap = new Map<number, { segs: Seg2D[]; minU: number; maxU: number; minV: number; maxV: number }>();
    for (let i = 0; i < nSegs; i++) {
      const r = findL(i);
      const s = segs[i];
      let entry = loopsMap.get(r);
      if (!entry) {
        entry = { segs: [], minU: Infinity, maxU: -Infinity, minV: Infinity, maxV: -Infinity };
        loopsMap.set(r, entry);
      }
      entry.segs.push(s);
      entry.minU = Math.min(entry.minU, s.u0, s.u1);
      entry.maxU = Math.max(entry.maxU, s.u0, s.u1);
      entry.minV = Math.min(entry.minV, s.v0, s.v1);
      entry.maxV = Math.max(entry.maxV, s.v0, s.v1);
    }

    // 2. Merge nested/concentric inner+outer loops whose 2D bounding boxes overlap (within 1.5 mm) into physical tube branches
    const loops = Array.from(loopsMap.values()).filter((l) => l.segs.length >= 4);
    const nLoops = loops.length;
    const brParent = new Int32Array(nLoops);
    for (let i = 0; i < nLoops; i++) brParent[i] = i;
    const findB = (x: number): number => {
      let r = x;
      while (brParent[r] !== r) r = brParent[r];
      return r;
    };
    // Pair concentric inner+outer wall loops (centers within <= 45% of smaller loop radius),
    // never merging side-by-side parallel branches of a folded horn!
    for (let i = 0; i < nLoops; i++) {
      const a = loops[i];
      const caU = 0.5 * (a.minU + a.maxU), caV = 0.5 * (a.minV + a.maxV);
      const radA = 0.25 * (a.maxU - a.minU + (a.maxV - a.minV));
      for (let j = i + 1; j < nLoops; j++) {
        const b = loops[j];
        const cbU = 0.5 * (b.minU + b.maxU), cbV = 0.5 * (b.minV + b.maxV);
        const radB = 0.25 * (b.maxU - b.minU + (b.maxV - b.minV));
        const dist = Math.hypot(caU - cbU, caV - cbV);
        if (dist <= Math.max(0.005, 0.45 * Math.min(radA, radB))) {
          const ri = findB(i), rj = findB(j);
          if (ri !== rj) brParent[ri] = rj;
        }
      }
    }

    const branchGroups = new Map<number, { segs: Seg2D[]; loopCount: number }>();
    for (let i = 0; i < nLoops; i++) {
      const r = findB(i);
      let bg = branchGroups.get(r);
      if (!bg) {
        bg = { segs: [], loopCount: 0 };
        branchGroups.set(r, bg);
      }
      bg.segs.push(...loops[i].segs);
      bg.loopCount++;
    }

    const branches: BranchSliceInfo[] = [];
    for (const bg of branchGroups.values()) {
      const info = analyzeBranchCluster(bg.segs, bg.loopCount);
      if (info) branches.push(info);
    }
    // Sort branches at slice q from smallest outer radius (mouthpiece/leadpipe) to largest (bell)
    branches.sort((a, b) => a.rOuter - b.rOuter);
    sliceBranches.push(branches);
  }

  // Compute unfolded length via Cauchy branch-count integral + genuine multi-branch U-turn bow arcs
  const counts = sliceBranches.map((b) => b.length);
  const maxBranches = Math.max(0, ...counts);
  if (maxBranches === 0) return null;

  let firstOpen = 0;
  while (firstOpen < N_SLICES && counts[firstOpen] === 0) firstOpen++;
  let lastOpen = N_SLICES - 1;
  while (lastOpen > firstOpen && counts[lastOpen] === 0) lastOpen--;

  let unfoldedLengthM = 0;
  for (let q = firstOpen; q <= lastOpen; q++) {
    const kq = counts[q];
    unfoldedLengthM += Math.max(1, kq) * dx;
    if (
      maxBranches >= 2 &&
      q > firstOpen &&
      counts[q] >= 1 &&
      counts[q - 1] >= 1 &&
      counts[q] !== counts[q - 1] &&
      Math.max(counts[q], counts[q - 1]) >= 2
    ) {
      unfoldedLengthM += 0.014 * Math.abs(counts[q] - counts[q - 1]);
    }
  }
  unfoldedLengthM = Math.max(0.02, unfoldedLengthM);

  // Order all (slice q, pass p) samples sequentially from mouthpiece (s = 0) -> bell (s = 1)!
  let orderedSamples: { s: number; q: number; passIdx: number; info: BranchSliceInfo }[] = [];
  if (maxBranches <= 1) {
    const openSpan = Math.max(1, lastOpen - firstOpen + 1);
    for (let q = firstOpen; q <= lastOpen; q++) {
      if (sliceBranches[q][0]) {
        orderedSamples.push({
          s: (q - firstOpen + 0.5) / openSpan,
          q,
          passIdx: 0,
          info: sliceBranches[q][0],
        });
      }
    }
    if (orderedSamples.length >= 6) {
      const rHead = (orderedSamples[0].info.rEff + orderedSamples[1].info.rEff + orderedSamples[2].info.rEff) / 3;
      const nSmp = orderedSamples.length;
      const rTail =
        (orderedSamples[nSmp - 1].info.rEff + orderedSamples[nSmp - 2].info.rEff + orderedSamples[nSmp - 3].info.rEff) / 3;
      if (rHead > rTail * 1.35) {
        orderedSamples = orderedSamples
          .slice()
          .reverse()
          .map((smp) => ({ ...smp, s: 1 - smp.s }));
      }
    }
  } else {
    const nPasses = maxBranches;
    const rawChain: { q: number; passIdx: number; info: BranchSliceInfo }[] = [];
    for (let p = 0; p < nPasses; p++) {
      const forward = p % 2 === 0;
      for (let step = 0; step < N_SLICES; step++) {
        const q = forward ? step : N_SLICES - 1 - step;
        const brs = sliceBranches[q];
        if (brs.length === 0) continue;
        if (q > 0 && q + 1 < N_SLICES && (counts[q] !== counts[q - 1] || counts[q] !== counts[q + 1])) {
          continue;
        }
        if (brs.length === nPasses) {
          rawChain.push({ q, passIdx: p, info: brs[p] });
        } else if (brs.length === 1) {
          const isBellSide = q > N_SLICES / 2 && brs[0].rOuter > 0.011;
          const ownerPass = isBellSide ? nPasses - 1 : 0;
          if (p === ownerPass) rawChain.push({ q, passIdx: p, info: brs[0] });
        }
      }
    }
    const total = Math.max(1, rawChain.length);
    for (let i = 0; i < rawChain.length; i++) {
      orderedSamples.push({
        s: (i + 0.5) / total,
        ...rawChain[i],
      });
    }
  }

  const profileRadii = new Array<number>(36).fill(0.007);
  if (orderedSamples.length > 0) {
    for (let k = 0; k < 36; k++) {
      const targetS = k / 35;
      let best = orderedSamples[0];
      let bestDist = Infinity;
      for (const smp of orderedSamples) {
        const d = Math.abs(smp.s - targetS);
        if (d < bestDist) {
          bestDist = d;
          best = smp;
        }
      }
      profileRadii[k] = best.info.rEff;
    }
    const sm = [...profileRadii];
    for (let k = 1; k + 1 < 36; k++) {
      sm[k] = 0.25 * profileRadii[k - 1] + 0.5 * profileRadii[k] + 0.25 * profileRadii[k + 1];
    }
    for (let k = 1; k + 1 < 36; k++) profileRadii[k] = sm[k];
  }

  const sculptedHoles: { axialFraction: number; radiusM: number; wallM: number }[] = [];
  if (topo.hasSideBreach && orderedSamples.length >= 6) {
    const holeCandidates: { s: number; radiusM: number }[] = [];
    for (let i = 1; i < orderedSamples.length; i++) {
      const prev = orderedSamples[i - 1];
      const cur = orderedSamples[i];
      const qGap = Math.abs(cur.q - prev.q);
      // Detect through-cut sculpted breaches that split or sever 1..6 interior slices on the same branch pass!
      if (cur.passIdx === prev.passIdx && qGap >= 2 && counts[cur.q] === counts[prev.q]) {
        const localR = 0.5 * (prev.info.rEff + cur.info.rEff);
        const gapWidthM = Math.max(dx, (qGap - 1) * dx);
        const holeR = Math.max(0.0035, Math.min(0.025, Math.min(localR * 0.85, 0.45 * gapWidthM)));
        holeCandidates.push({ s: 0.5 * (prev.s + cur.s), radiusM: holeR });
      }
    }
    for (let i = 2; i + 2 < orderedSamples.length; i++) {
      const smp = orderedSamples[i];
      const q = smp.q;
      if (q <= 1 || q >= N_SLICES - 2) continue;
      if (counts[q] !== counts[q - 1] || counts[q] !== counts[q + 1]) continue;

      const inf = smp.info;
      const rayEscaped = inf.escapeArcRad >= (20 * Math.PI) / 180;
      const mergedCLoop =
        inf.loopCount === 1 &&
        orderedSamples[i - 1].info.loopCount >= 2 &&
        orderedSamples[i + 1].info.loopCount >= 2;

      if (rayEscaped || mergedCLoop) {
        const arc = rayEscaped ? inf.escapeArcRad : 0.45;
        const holeR = Math.max(0.003, Math.min(0.025, 0.5 * inf.rOuter * arc));
        holeCandidates.push({ s: smp.s, radiusM: holeR });
      }
    }
    holeCandidates.sort((a, b) => a.s - b.s);

    let idx = 0;
    while (idx < holeCandidates.length) {
      let j = idx;
      let sumS = 0;
      let maxR = 0;
      while (j < holeCandidates.length && holeCandidates[j].s - holeCandidates[idx].s < 0.08) {
        sumS += holeCandidates[j].s;
        if (holeCandidates[j].radiusM > maxR) maxR = holeCandidates[j].radiusM;
        j++;
      }
      const meanS = sumS / (j - idx);
      sculptedHoles.push({
        axialFraction: +Math.max(0.08, Math.min(0.95, meanS)).toFixed(4),
        radiusM: +maxR.toFixed(4),
        wallM: 0.0022,
      });
      idx = j;
    }

    if (sculptedHoles.length === 0 && topo.hasClosedTunnelBreach) {
      let bestS = 0.78;
      let maxArc = 1e-3;
      for (let i = 3; i + 3 < orderedSamples.length; i++) {
        if (orderedSamples[i].info.escapeArcRad > maxArc) {
          maxArc = orderedSamples[i].info.escapeArcRad;
          bestS = orderedSamples[i].s;
        }
      }
      sculptedHoles.push({ axialFraction: +bestS.toFixed(4), radiusM: 0.0055, wallM: 0.0022 });
    }
  }

  let muteFactor = 0;
  const bellSamples = orderedSamples.filter((smp) => smp.s >= 0.82 && smp.s <= 0.98);
  if (bellSamples.length > 0) {
    const bodySamples = orderedSamples.filter((smp) => smp.s >= 0.3 && smp.s <= 0.75);
    const refSource = bodySamples.length > 0 ? bodySamples : orderedSamples;
    const refRadii = refSource.map((smp) => smp.info.rEff).sort((a, b) => a - b);
    const midIdx = Math.floor(refRadii.length / 2);
    const refReff =
      refRadii.length % 2 === 1
        ? refRadii[midIdx]
        : 0.5 * (refRadii[midIdx - 1] + refRadii[midIdx]);
    const refArea = Math.max(1e-8, refReff * refReff);
    let minAreaRatio = 1;
    let minStarRatio = 1;
    for (const smp of bellSamples) {
      const areaRatio = (smp.info.rEff * smp.info.rEff) / refArea;
      if (areaRatio < minAreaRatio) minAreaRatio = areaRatio;
      if (smp.info.minRatio < minStarRatio) minStarRatio = smp.info.minRatio;
    }
    const areaConstriction = Math.max(0, (0.76 - minAreaRatio) / 0.45);
    const starConstriction = Math.max(0, (0.72 - minStarRatio) / 0.50);
    muteFactor = +Math.min(0.88, Math.max(areaConstriction, starConstriction * 0.85)).toFixed(3);
  }

  return {
    boreAxis,
    minCoord: minB,
    maxCoord: maxB,
    unfoldedLengthM,
    profileRadii,
    sculptedHoles,
    muteFactor,
    genus: topo.genus,
    boundaryEdges: topo.boundaryEdges,
  };
}

function analyzeHollowMeshAirway(g: SceneGeom): MeshAirwayAnalysis | null {
  const faces = g.faces;
  if (!faces || faces.length < 12) return null;
  const oriented = getOrientedZupVertices(g);
  if (!oriented || oriented.verts.length < 12) return null;

  const base = oriented.cacheable
    ? meshAnalysisCache.get(oriented.verts, faces, () => analyzeHollowMeshAirwayLocal(oriented.verts, faces))
    : analyzeHollowMeshAirwayLocal(oriented.verts, faces);
  if (!base) return null;

  const offB = g.pos?.[base.boreAxis] ?? 0;
  if (offB === 0) return base;
  return {
    ...base,
    minCoord: base.minCoord + offB,
    maxCoord: base.maxCoord + offB,
  };
}

// ---------------------------------------------------------------------------
// Node-Level Bore Geometry Aggregation (Primitives + Hollow Meshes + CSG Cuts)
// ---------------------------------------------------------------------------

interface AxialBoreSlice {
  boreAxis: 0 | 1 | 2;
  minCoord: number;
  maxCoord: number;
  lengthM: number;
  hasHollowFoldedMesh: boolean;
  hasGlobularPrimitive: boolean;
  branchSegments: { lengthM: number; radiusM: number; axis: [number, number, number] }[];
  muteFactor: number;
  radiiAtStations: (nStations: number) => number[];
  transverseHoles: { axialFraction: number; radiusM: number; wallM: number }[];
}

function cylinderUnitAxis(g: SceneGeom): [number, number, number] {
  if (g.fromto && g.fromto.length >= 6) {
    const dx = g.fromto[3] - g.fromto[0];
    const dy = g.fromto[4] - g.fromto[1];
    const dz = g.fromto[5] - g.fromto[2];
    const len = Math.hypot(dx, dy, dz);
    if (len > 1e-8) return [dx / len, dy / len, dz / len];
  }
  const R = geomRot3(g);
  return [R[2], R[5], R[8]];
}

function geomSpanOnAxis(g: SceneGeom, axis: 0 | 1 | 2): [number, number] {
  if (g.type === 'mesh') {
    const oriented = getOrientedZupVertices(g);
    const off = g.pos?.[axis] ?? 0;
    if (oriented && oriented.verts.length >= 3) {
      const rv = oriented.verts;
      let lo = Infinity, hi = -Infinity;
      for (let i = axis; i < rv.length; i += 3) {
        const v = rv[i] + off;
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
      if (Number.isFinite(lo)) return [lo, hi];
    }
  }
  const c = g.pos?.[axis] ?? 0;
  if (g.fromto && g.fromto.length >= 6) {
    const a = g.fromto[axis];
    const b = g.fromto[axis + 3];
    const r = g.size[0] ?? 0.005;
    if (g.type === 'cylinder') {
      const u = cylinderUnitAxis(g);
      const ua = Math.abs(u[axis]);
      const radProj = r * Math.sqrt(Math.max(0, 1 - ua * ua));
      return [Math.min(a, b) - radProj, Math.max(a, b) + radProj];
    }
    return [Math.min(a, b) - r, Math.max(a, b) + r];
  }
  if (g.type === 'box') {
    const R = geomRot3(g);
    const sx = Math.abs(g.size[0] ?? 0.02);
    const sy = Math.abs(g.size[1] ?? sx);
    const sz = Math.abs(g.size[2] ?? sx);
    const row = axis * 3;
    const ext = Math.abs(R[row]) * sx + Math.abs(R[row + 1]) * sy + Math.abs(R[row + 2]) * sz;
    return [c - ext, c + ext];
  }
  if (g.type === 'cylinder' || g.type === 'capsule') {
    const u = cylinderUnitAxis(g);
    const ua = Math.abs(u[axis]);
    const r = Math.abs(g.size[0] ?? 0.01);
    const h = Math.abs(g.size[1] ?? 0.05);
    const ext = g.type === 'capsule'
      ? h * ua + r
      : h * ua + r * Math.sqrt(Math.max(0, 1 - ua * ua));
    return [c - ext, c + ext];
  }
  if (g.type === 'ellipsoid') {
    const R = geomRot3(g);
    const rx = Math.abs(g.size[0] ?? 0.02);
    const ry = Math.abs(g.size[1] ?? rx);
    const rz = Math.abs(g.size[2] ?? rx);
    const row = axis * 3;
    const ext = Math.hypot(R[row] * rx, R[row + 1] * ry, R[row + 2] * rz);
    return [c - ext, c + ext];
  }
  const r = Math.abs(g.size[0] ?? 0.02);
  return [c - r, c + r];
}

function coaxialHydraulicRadius(g: SceneGeom, boreAxis: 0 | 1 | 2): number {
  if (g.type === 'box') {
    const perp = ([0, 1, 2] as const).filter((a) => a !== boreAxis);
    const [a0, a1] = geomSpanOnAxis(g, perp[0]);
    const [b0, b1] = geomSpanOnAxis(g, perp[1]);
    return Math.sqrt(Math.max(1e-8, ((a1 - a0) * (b1 - b0)) / Math.PI));
  }
  if (g.type === 'ellipsoid') {
    const perp = ([0, 1, 2] as const).filter((a) => a !== boreAxis);
    const [a0, a1] = geomSpanOnAxis(g, perp[0]);
    const [b0, b1] = geomSpanOnAxis(g, perp[1]);
    return 0.5 * Math.sqrt(Math.max(1e-8, (a1 - a0) * (b1 - b0)));
  }
  return Math.max(0.001, g.size[0] ?? 0.007);
}

const boreSliceCache = new Map<string, AxialBoreSlice>();
const MAX_BORE_SLICE_CACHE = 96;

function computeBoreGeomSig(node: SceneNode): string {
  let sig = `${node.id}|${node.isTube ? 1 : 0}|${node.innerRadius ?? ''}|${node.sculptVersion ?? 0}|${node.sculptEdited ? 1 : 0}`;
  const geoms = node.geoms;
  if (geoms) {
    for (let i = 0; i < geoms.length; i++) {
      const g = geoms[i];
      if (g.type === 'plane') continue;
      if (g.role === 'visual' || g.role === 'acoustic') {
        if ((g.role === 'acoustic' || (g.name && /reed|mp_cup|mouthpiece_cup|mp_shank|throat/i.test(g.name))) && g.size) {
          sig += `;exc:${g.name}:${g.size.join(',')}`;
        }
        continue;
      }
      const rv = g.renderVertices ?? g.vertices;
      let mTag = '';
      if (g.type === 'mesh' && rv && rv.length >= 9) {
        const len = rv.length;
        const mid = (len >> 1) - ((len >> 1) % 3);
        mTag = `${len}:${g.faces?.length ?? 0}:${Math.round(rv[0] * 1e5)}:${Math.round(rv[mid] * 1e5)}:${Math.round(rv[len - 1] * 1e5)}`;
      }
      sig += `;${g.csgDerived ?? ''}:${g.csg ?? ''}:${g.type}:${g.size ? g.size.join(',') : ''}:${g.pos ? g.pos.join(',') : ''}:${g.quat ? g.quat.join(',') : ''}:${g.euler ? g.euler.join(',') : ''}:${g.fromto ? g.fromto.join(',') : ''}:${mTag}`;
    }
  }
  return sig;
}

function inspectNodeBoreGeometry(node: SceneNode): AxialBoreSlice {
  const sig = computeBoreGeomSig(node);
  const cached = boreSliceCache.get(sig);
  if (cached) {
    boreSliceCache.delete(sig);
    boreSliceCache.set(sig, cached);
    return cached;
  }

  const geoms = node.geoms ?? [];
  // Keep `!csgDerived` authored positives primary; fall back to `csgDerived === 'visual'` ONLY when `rawPositives.length === 0`!
  const rawPositives = geoms.filter(
    (g) => !g.csgDerived && g.csg !== 'difference' && g.csg !== 'intersection' && g.role !== 'visual' && g.role !== 'acoustic' && g.type !== 'plane',
  );
  const positives = rawPositives.length > 0
    ? rawPositives
    : geoms.filter((g) => g.csgDerived === 'visual' && g.type === 'mesh');
  const negatives = rawPositives.length > 0
    ? geoms.filter((g) => !g.csgDerived && g.csg === 'difference')
    : [];

  const meshGeoms = positives.filter((g) => g.type === 'mesh' && g.faces && (g.renderVertices || g.vertices));
  const primaryMeshAnalysis = meshGeoms.length === 1 && positives.length === 1
    ? analyzeHollowMeshAirway(meshGeoms[0])
    : null;

  const spans: [number, number][] = [0, 1, 2].map((ax) => {
    let lo = Infinity, hi = -Infinity;
    for (const g of positives) {
      const [g0, g1] = geomSpanOnAxis(g, ax as 0 | 1 | 2);
      if (g0 < lo) lo = g0;
      if (g1 > hi) hi = g1;
    }
    return Number.isFinite(lo) ? [lo, hi] : [-0.15, 0.15];
  });
  const lengths = spans.map(([lo, hi]) => hi - lo);
  let boreAxis: 0 | 1 | 2 = 2;
  if (lengths[0] >= lengths[1] && lengths[0] >= lengths[2]) boreAxis = 0;
  else if (lengths[1] >= lengths[0] && lengths[1] >= lengths[2]) boreAxis = 1;

  const [minCoord, maxCoord] = spans[boreAxis];
  const bboxLengthM = Math.max(0.06, maxCoord - minCoord);
  const perpAxes = ([0, 1, 2] as const).filter((a) => a !== boreAxis);

  // Separate coaxial bore cutters from transverse CSG tonehole/window cutters using full 3D orientation!
  const coaxialBores: SceneGeom[] = [];
  let transverseHoles: { axialFraction: number; radiusM: number; wallM: number }[] = [];

  for (const neg of negatives) {
    // Windway / fipple / labium cuts are the primary excitation aperture (modeled by mouthRadiusM),
    // not unpadded side breach toneholes.
    if (neg.name && /windway|labium|mouthpiece|embouchure|fipple/i.test(neg.name)) {
      continue;
    }
    const [n0, n1] = geomSpanOnAxis(neg, boreAxis);
    const axialSpan = n1 - n0;
    const center = 0.5 * (n0 + n1);

    if (neg.type === 'cylinder' || neg.type === 'capsule') {
      const u = cylinderUnitAxis(neg);
      const cosBore = Math.abs(u[boreAxis]);
      const rNeg = Math.abs(neg.size[0] ?? 0.005);
      if (cosBore > 0.72 && axialSpan > bboxLengthM * 0.35) {
        coaxialBores.push(neg);
      } else if (rNeg >= 0.0012 && rNeg <= 0.040) {
        const frac = Math.max(0.08, Math.min(0.94, (center - minCoord) / bboxLengthM));
        transverseHoles.push({
          axialFraction: +frac.toFixed(4),
          radiusM: rNeg,
          wallM: 0.0035,
        });
      }
    } else if (neg.type === 'box' || neg.type === 'ellipsoid' || neg.type === 'sphere' || neg.type === 'mesh') {
      const [p0a, p0b] = geomSpanOnAxis(neg, perpAxes[0]);
      const [p1a, p1b] = geomSpanOnAxis(neg, perpAxes[1]);
      const spanP0 = p0b - p0a;
      const spanP1 = p1b - p1a;
      const outerP0 = Math.max(0.004, spans[perpAxes[0]][1] - spans[perpAxes[0]][0]);
      const outerP1 = Math.max(0.004, spans[perpAxes[1]][1] - spans[perpAxes[1]][0]);
      const isCoaxialBox =
        axialSpan > bboxLengthM * 0.35 &&
        spanP0 < outerP0 * 0.96 &&
        spanP1 < outerP1 * 0.96;

      if (isCoaxialBox) {
        coaxialBores.push(neg);
      } else {
        const minPerpSpan = Math.min(spanP0, spanP1);
        const rEq = neg.type === 'box'
          ? Math.sqrt(Math.max(1e-8, (axialSpan * minPerpSpan) / Math.PI))
          : 0.5 * Math.sqrt(Math.max(1e-8, axialSpan * minPerpSpan));
        if (rEq >= 0.0012 && rEq <= 0.040 && axialSpan < bboxLengthM * 0.65) {
          const frac = Math.max(0.08, Math.min(0.94, (center - minCoord) / bboxLengthM));
          transverseHoles.push({
            axialFraction: +frac.toFixed(4),
            radiusM: +rEq.toFixed(4),
            wallM: 0.0035,
          });
        }
      }
    }
  }

  let muteFactor = primaryMeshAnalysis?.muteFactor ?? 0;
  if (primaryMeshAnalysis) {
    transverseHoles.push(...primaryMeshAnalysis.sculptedHoles);
  } else {
    for (const mg of meshGeoms) {
      const ma = analyzeHollowMeshAirway(mg);
      if (!ma) continue;
      if (ma.muteFactor > muteFactor) muteFactor = ma.muteFactor;
      const [m0, m1] = geomSpanOnAxis(mg, boreAxis);
      for (const sh of ma.sculptedHoles) {
        const worldCoord = m0 + sh.axialFraction * (m1 - m0);
        const bodyFrac = Math.max(0.08, Math.min(0.96, (worldCoord - minCoord) / bboxLengthM));
        transverseHoles.push({
          axialFraction: +bodyFrac.toFixed(4),
          radiusM: sh.radiusM,
          wallM: sh.wallM,
        });
      }
    }
  }

  const hasGlobularPrimitive = positives.some((g) => g.type === 'sphere' || g.type === 'ellipsoid');
  const branchSegments: { lengthM: number; radiusM: number; axis: [number, number, number] }[] = [];
  for (const g of positives) {
    if (g.type === 'cylinder' || g.type === 'capsule') {
      const axis = cylinderUnitAxis(g);
      const len = g.fromto && g.fromto.length >= 6
        ? Math.hypot(g.fromto[3] - g.fromto[0], g.fromto[4] - g.fromto[1], g.fromto[5] - g.fromto[2])
        : 2 * Math.abs(g.size[1] ?? 0.05);
      const rOuter = Math.max(0.003, Math.abs(g.size[0] ?? 0.01));
      const rInner = Math.max(0.0025, rOuter - Math.min(0.0022, rOuter * 0.22));
      if (len > 0.03) {
        branchSegments.push({ lengthM: len, radiusM: rInner, axis });
      }
    }
  }

  if (primaryMeshAnalysis) {
    const prof = primaryMeshAnalysis.profileRadii;
    const meshSlice: AxialBoreSlice = {
      boreAxis: primaryMeshAnalysis.boreAxis,
      minCoord: primaryMeshAnalysis.minCoord,
      maxCoord: primaryMeshAnalysis.maxCoord,
      lengthM: primaryMeshAnalysis.unfoldedLengthM,
      hasHollowFoldedMesh: primaryMeshAnalysis.unfoldedLengthM > bboxLengthM * 1.35,
      hasGlobularPrimitive,
      branchSegments,
      muteFactor,
      radiiAtStations: (nStations: number) => {
        const out = new Array<number>(nStations);
        const profLast = prof.length - 1;
        const scale = nStations <= 1 ? 0 : profLast / (nStations - 1);
        for (let k = 0; k < nStations; k++) {
          const u = k * scale;
          const idx0 = Math.floor(u);
          const idx1 = idx0 < profLast ? idx0 + 1 : profLast;
          const frac = u - idx0;
          out[k] = prof[idx0] * (1 - frac) + prof[idx1] * frac;
        }
        return out;
      },
      transverseHoles,
    };
    if (boreSliceCache.size >= MAX_BORE_SLICE_CACHE) {
      const oldest = boreSliceCache.keys().next().value;
      if (oldest !== undefined) boreSliceCache.delete(oldest);
    }
    boreSliceCache.set(sig, meshSlice);
    return meshSlice;
  }

  // Precompute per-geom axial spans & radii ONCE (previously recomputed inside the O(nStations) station loop!)
  const preparedCoaxial = coaxialBores.map((cb) => {
    const [c0, c1] = geomSpanOnAxis(cb, boreAxis);
    return { c0, c1, r: coaxialHydraulicRadius(cb, boreAxis) };
  });
  const preparedPositives = positives.map((p) => {
    const [p0, p1] = geomSpanOnAxis(p, boreAxis);
    let rOuter = 0.012;
    let meshProfile: number[] | null = null;
    if (p.type === 'cylinder' || p.type === 'capsule' || p.type === 'sphere') {
      rOuter = p.size[0] ?? 0.01;
    } else if (p.type === 'box') {
      const [a0, a1] = geomSpanOnAxis(p, perpAxes[0]);
      const [b0, b1] = geomSpanOnAxis(p, perpAxes[1]);
      rOuter = Math.sqrt(Math.max(1e-8, ((a1 - a0) * (b1 - b0)) / Math.PI));
    } else if (p.type === 'mesh' && p.faces && (p.renderVertices || p.vertices)) {
      const ma = analyzeHollowMeshAirway(p);
      if (ma) meshProfile = ma.profileRadii;
    }
    return { p0, p1, invSpan: 1 / Math.max(1e-4, p1 - p0), rOuter, meshProfile };
  });

  const sampleRawStations = (nStations: number, reverseDir: boolean): number[] => {
    if (node.isTube && typeof node.innerRadius === 'number' && node.innerRadius > 0) {
      return new Array<number>(nStations).fill(node.innerRadius);
    }

    const out = new Array<number>(nStations);
    const invN = nStations <= 1 ? 0 : 1 / (nStations - 1);
    for (let k = 0; k < nStations; k++) {
      const rawU = k * invN;
      const u = reverseDir ? 1 - rawU : rawU;
      const coord = minCoord + u * bboxLengthM;

      let rInner = 0;
      for (let i = 0; i < preparedCoaxial.length; i++) {
        const cb = preparedCoaxial[i];
        if (coord >= cb.c0 - 1e-4 && coord <= cb.c1 + 1e-4) {
          if (cb.r > rInner) rInner = cb.r;
        }
      }

      if (rInner <= 0) {
        let rOuterAtStation = 0;
        for (let i = 0; i < preparedPositives.length; i++) {
          const pp = preparedPositives[i];
          if (coord >= pp.p0 - 1e-3 && coord <= pp.p1 + 1e-3) {
            if (pp.meshProfile) {
              const prof = pp.meshProfile;
              const localU = Math.max(0, Math.min(1, (coord - pp.p0) * pp.invSpan));
              const fIdx = localU * (prof.length - 1);
              const i0 = Math.floor(fIdx);
              const i1 = i0 + 1 < prof.length ? i0 + 1 : prof.length - 1;
              const rMesh = prof[i0] * (1 - (fIdx - i0)) + prof[i1] * (fIdx - i0);
              if (rMesh > rInner) rInner = rMesh;
              continue;
            }
            if (pp.rOuter > rOuterAtStation) rOuterAtStation = pp.rOuter;
          }
        }
        if (rInner <= 0 && rOuterAtStation > 0) {
          rInner = Math.max(0.0035, rOuterAtStation - Math.min(0.0022, rOuterAtStation * 0.22));
        }
      }

      out[k] = rInner > 0 ? rInner : 0.0075;
    }

    if (positives.length >= 2 && out.length >= 5) {
      const smoothed = out.slice();
      for (let i = 1; i + 1 < out.length; i++) {
        smoothed[i] = 0.25 * out[i - 1] + 0.5 * out[i] + 0.25 * out[i + 1];
      }
      return smoothed;
    }
    return out;
  };

  // Auto-detect horns built along -X/-Y/-Z (wide bell at minCoord, narrow mouthpiece at maxCoord)
  const probe = sampleRawStations(16, false);
  const rHead = (probe[0] + probe[1] + probe[2]) / 3;
  const rTail = (probe[15] + probe[14] + probe[13]) / 3;
  const reversePrimitiveAxis = rHead > rTail * 1.35;
  if (reversePrimitiveAxis && transverseHoles.length > 0) {
    transverseHoles = transverseHoles.map((h) => ({
      ...h,
      axialFraction: roundN(Math.max(0.08, Math.min(0.96, 1 - h.axialFraction)), 10000),
    }));
  }

  const radiiAtStations = (nStations: number): number[] => sampleRawStations(nStations, reversePrimitiveAxis);

  const primSlice: AxialBoreSlice = {
    boreAxis,
    minCoord,
    maxCoord,
    lengthM: bboxLengthM,
    hasHollowFoldedMesh: false,
    hasGlobularPrimitive,
    branchSegments,
    muteFactor,
    radiiAtStations,
    transverseHoles,
  };
  if (boreSliceCache.size >= MAX_BORE_SLICE_CACHE) {
    const oldest = boreSliceCache.keys().next().value;
    if (oldest !== undefined) boreSliceCache.delete(oldest);
  }
  boreSliceCache.set(sig, primSlice);
  return primSlice;
}

// ---------------------------------------------------------------------------
// 1D Conical Acoustic Transfer-Matrix Wave Solver (Caussé / Keefe / Schwinger)
// ---------------------------------------------------------------------------

interface TmmSolution {
  fMin: number;
  fStep: number;
  magNorm: number[];
  peaksHz: number[];
  peaksMag: number[];
}

const tmmCache = new Map<string, TmmSolution>();

function solveConicalBoreTMM(
  radii: number[],
  totalBoreLengthM: number,
  toneholes: ToneholeStation[],
  isOpenInputFlute: boolean,
  muteFactor: number,
): TmmSolution {
  const nNodes = radii.length;
  const nSegs = Math.max(1, nNodes - 1);
  const segLen = Math.max(1e-4, totalBoreLengthM) / nSegs;

  // Compact cache key on quantized geometry + open holes so steady sustain costs 0.000 ms!
  const rSig = [0, 6, 12, 18, 24, nNodes - 1]
    .map((idx) => Math.round((radii[Math.min(nNodes - 1, idx)] ?? 0.007) * 10000))
    .join(',');
  const hSig = toneholes
    .filter((t) => t.openAmount > 0.02)
    .map((t) => `${Math.round(t.axialFraction * 10000)}:${Math.round(t.radiusMm * 10)}:${Math.round(t.openAmount * 100)}`)
    .join(';');
  const cacheKey = `${Math.round(totalBoreLengthM * 100000)}|${rSig}|${hSig}|${isOpenInputFlute ? 1 : 0}|${Math.round(muteFactor * 100)}`;
  const hit = tmmCache.get(cacheKey);
  if (hit) {
    tmmCache.delete(cacheKey);
    tmmCache.set(cacheKey, hit);
    return hit;
  }
  if (tmmCache.size >= 180) {
    const oldest = tmmCache.keys().next().value;
    if (oldest !== undefined) tmmCache.delete(oldest);
  }

  // Flat segment-indexed tonehole array (replaces Map.get inside 39,200-iteration loop!)
  interface PreparedTmmHole {
    rHoleM: number;
    z0Hole: number;
    resistOpen: number;
    inertOpen: number;
  }
  const rhoC = AIR_DENSITY * SPEED_OF_SOUND_WARM_AIR;
  const holesBySeg: (PreparedTmmHole[] | null)[] = new Array(nSegs).fill(null);
  const addHoleWeight = (segIdx: number, rH: number, tEff: number, openW: number) => {
    if (openW <= 0.005 || segIdx < 1 || segIdx >= nSegs) return;
    let list = holesBySeg[segIdx];
    if (!list) {
      list = [];
      holesBySeg[segIdx] = list;
    }
    list.push({
      rHoleM: rH,
      z0Hole: rhoC / (Math.PI * rH * rH),
      resistOpen: 0.018 / Math.max(0.15, openW),
      inertOpen: tEff / Math.max(0.08, openW),
    });
  };
  for (let i = 0; i < toneholes.length; i++) {
    const th = toneholes[i];
    if (th.openAmount <= 0.02) continue;
    const exactSeg = Math.max(1, Math.min(nSegs - 1.001, th.axialFraction * nSegs));
    const s0 = Math.floor(exactSeg);
    const w1 = exactSeg - s0;
    const rH = Math.max(0.0015, th.radiusMm / 1000);
    const tEff = 0.0028 + 1.45 * rH;
    addHoleWeight(s0, rH, tEff, th.openAmount * (1 - w1));
    addHoleWeight(s0 + 1, rH, tEff, th.openAmount * w1);
  }

  // Precompute all frequency-independent segment geometry constants ONCE before the 1120-bin sweep!
  const segInvRMean = new Float64Array(nSegs);
  const segZc01 = new Float64Array(nSegs);
  const segInvZc01 = new Float64Array(nSegs);
  const segIsCyl = new Uint8Array(nSegs);
  const segX0 = new Float64Array(nSegs);
  const segX1 = new Float64Array(nSegs);
  const segInvX0 = new Float64Array(nSegs);
  const segInvX1 = new Float64Array(nSegs);
  const segX1OverX0 = new Float64Array(nSegs);
  const segX0OverX1 = new Float64Array(nSegs);
  const segLOverX1 = new Float64Array(nSegs);
  const segACoef = new Float64Array(nSegs);
  const segDCoef = new Float64Array(nSegs);
  const segVolFactor = new Float64Array(nSegs);

  for (let s = 0; s < nSegs; s++) {
    const r0 = Math.max(0.0018, radii[s]);
    const r1 = Math.max(0.0018, radii[s + 1]);
    segInvRMean[s] = 1 / (0.5 * (r0 + r1));
    const zc = rhoC / (Math.PI * r0 * r1);
    segZc01[s] = zc;
    segInvZc01[s] = 1 / zc;
    const dr = r1 - r0;
    if (Math.abs(dr) < 1e-5) {
      segIsCyl[s] = 1;
    } else {
      const x0 = (r0 * segLen) / dr;
      const x1 = x0 + segLen;
      segX0[s] = x0;
      segX1[s] = x1;
      segInvX0[s] = 1 / x0;
      segInvX1[s] = 1 / x1;
      segX1OverX0[s] = x1 / x0;
      segX0OverX1[s] = x0 / x1;
      segLOverX1[s] = segLen / x1;
      segACoef[s] = (3 * x1 - segLen) / (6 * x0);
      segDCoef[s] = (3 * x0 + segLen) / (6 * x1);
      segVolFactor[s] = 1 + (segLen * segLen) / (3 * x0 * x1);
    }
  }

  const rMouth = Math.max(0.002, radii[0]);
  const rMid = Math.max(0.003, radii[Math.floor(nNodes * 0.5)]);
  const z0Mouth = rhoC / (Math.PI * rMouth * rMouth);
  const zRef = rhoC / (Math.PI * rMouth * rMid);
  const invZRef = 1 / zRef;
  const rBell = Math.max(0.0025, radii[nNodes - 1]);
  const z0Bell = rhoC / (Math.PI * rBell * rBell);
  const muteMassBoost = 1 + 2.4 * muteFactor;
  const muteResistBoost = 1 + 3.5 * muteFactor * muteFactor;
  const zBellResistBase = z0Bell * muteResistBoost;
  const zBellMassBase = z0Bell * muteMassBoost;

  const fMin = 28;
  const fStep = 4.0;
  const nFreqs = 1120; // 28 Hz .. 4504 Hz at 4 Hz resolution
  const magNorm = new Array<number>(nFreqs);
  const invSpeed = (2 * Math.PI) / SPEED_OF_SOUND_WARM_AIR;

  for (let m = 0; m < nFreqs; m++) {
    const f = fMin + m * fStep;
    const k = f * invSpeed;
    const kSq = k * k;
    // Hoist sin(kL), cos(kL), and sqrt(f) ONCE per frequency bin instead of per segment (35x fewer trig/sqrt calls!)
    const kL = k * segLen;
    const sinKL = Math.sin(kL);
    const cosKL = Math.cos(kL);
    const alphaBase = 1.05e-5 * Math.sqrt(f);

    const ka = k * rBell;
    const ka2 = ka * ka;
    let pRe = zBellResistBase * ((0.25 * ka2) / (1 + 0.25 * ka2));
    let pIm = zBellMassBase * ((0.6133 * ka) / (1 + 0.38 * ka2));
    let uRe = 1.0;
    let uIm = 0.0;

    // Propagate (p, U) backward from bell (seg = nSegs - 1) to mouthpiece (seg = 0)
    for (let s = nSegs - 1; s >= 0; s--) {
      const alpha = alphaBase * segInvRMean[s];
      const aL = alpha * segLen;
      const expAL = Math.exp(aL);
      const invExpAL = 1 / expAL;
      const coshAL = 0.5 * (expAL + invExpAL);
      const sinhAL = 0.5 * (expAL - invExpAL);

      const sRe = sinKL * coshAL;
      const sIm = -cosKL * sinhAL;
      const cRe = cosKL * coshAL;
      const cIm = sinKL * sinhAL;

      const zc01 = segZc01[s];
      const invZc01 = segInvZc01[s];

      let ARe: number, AIm: number;
      let BRe: number, BIm: number;
      let CRe: number, CIm: number;
      let DRe: number, DIm: number;

      if (segIsCyl[s] === 1) {
        ARe = cRe; AIm = cIm;
        DRe = cRe; DIm = cIm;
        BRe = -zc01 * sIm; BIm = zc01 * sRe;
        CRe = -sIm * invZc01; CIm = sRe * invZc01;
      } else {
        const x0 = segX0[s];
        const x1 = segX1[s];
        if (Math.abs(k * x0) < 1e-3 || Math.abs(k * x1) < 1e-3) {
          const zRe = kL, zIm = -aL;
          const z2Re = zRe * zRe - zIm * zIm;
          const z2Im = 2 * zRe * zIm;
          const aCoef = segACoef[s];
          const dCoef = segDCoef[s];
          ARe = 1 - aCoef * z2Re;
          AIm = -aCoef * z2Im;
          DRe = 1 - dCoef * z2Re;
          DIm = -dCoef * z2Im;
          BRe = -zc01 * sIm;
          BIm = zc01 * sRe;
          const vf = segVolFactor[s];
          CRe = -zIm * vf * invZc01;
          CIm = zRe * vf * invZc01;
        } else {
          const invKMagSq = 1 / (kSq + alpha * alpha);
          const invKRe = k * invKMagSq;
          const invKIm = alpha * invKMagSq;
          const invX0 = segInvX0[s];
          const invX1 = segInvX1[s];
          const invKx0Re = invKRe * invX0;
          const invKx0Im = invKIm * invX0;
          const invKx1Re = invKRe * invX1;
          const invKx1Im = invKIm * invX1;

          const q0Re = invKx0Re * sRe - invKx0Im * sIm;
          const q0Im = invKx0Re * sIm + invKx0Im * sRe;
          const x1Ox0 = segX1OverX0[s];
          ARe = x1Ox0 * cRe - q0Re;
          AIm = x1Ox0 * cIm - q0Im;

          const q1Re = invKx1Re * sRe - invKx1Im * sIm;
          const q1Im = invKx1Re * sIm + invKx1Im * sRe;
          const x0Ox1 = segX0OverX1[s];
          DRe = x0Ox1 * cRe + q1Re;
          DIm = x0Ox1 * cIm + q1Im;

          BRe = -zc01 * sIm;
          BIm = zc01 * sRe;

          const k1Re = 1 + (invKx0Re * invKx1Re - invKx0Im * invKx1Im);
          const k1Im = invKx0Re * invKx1Im + invKx0Im * invKx1Re;
          const lOx1 = segLOverX1[s];
          const k2Re = lOx1 * invKx0Re;
          const k2Im = lOx1 * invKx0Im;

          const mRe = (k1Re * sRe - k1Im * sIm) - (k2Re * cRe - k2Im * cIm);
          const mIm = (k1Re * sIm + k1Im * sRe) - (k2Re * cIm + k2Im * cRe);
          CRe = -mIm * invZc01;
          CIm = mRe * invZc01;
        }
      }

      const nextPRe = ARe * pRe - AIm * pIm + (BRe * uRe - BIm * uIm);
      const nextPIm = ARe * pIm + AIm * pRe + (BRe * uIm + BIm * uRe);
      const nextURe = CRe * pRe - CIm * pIm + (DRe * uRe - DIm * uIm);
      const nextUIm = CRe * pIm + CIm * pRe + (DRe * uIm + DIm * uRe);

      pRe = nextPRe;
      pIm = nextPIm;
      uRe = nextURe;
      uIm = nextUIm;

      // Apply parallel Keefe complex tonehole / sculpted-breach shunt admittance U <- U + Y_hole * p
      const holes = holesBySeg[s];
      if (holes !== null) {
        for (let hi = 0; hi < holes.length; hi++) {
          const h = holes[hi];
          const kh = k * h.rHoleM;
          const kh2 = kh * kh;
          const zHoleRe = h.z0Hole * ((0.25 * kh2) / (1 + 0.25 * kh2) + h.resistOpen);
          const zHoleIm = h.z0Hole * (k * h.inertOpen);
          const invDenom = 1 / (zHoleRe * zHoleRe + zHoleIm * zHoleIm + 1e-18);
          const yRe = zHoleRe * invDenom;
          const yIm = -zHoleIm * invDenom;
          uRe += yRe * pRe - yIm * pIm;
          uIm += yRe * pIm + yIm * pRe;
        }
      }
    }

    if (isOpenInputFlute) {
      const km = k * rMouth;
      const km2 = km * km;
      const zEmbRe = z0Mouth * ((0.25 * km2) / (1 + 0.25 * km2));
      const zEmbIm = z0Mouth * ((0.85 * km) / (1 + 0.45 * km2));
      pRe += zEmbRe * uRe - zEmbIm * uIm;
      pIm += zEmbRe * uIm + zEmbIm * uRe;
      const pMag = Math.sqrt(pRe * pRe + pIm * pIm) + 1e-12;
      const uMag = Math.sqrt(uRe * uRe + uIm * uIm);
      magNorm[m] = (uMag * z0Mouth) / pMag;
    } else {
      const uMag = Math.sqrt(uRe * uRe + uIm * uIm) + 1e-12;
      const pMag = Math.sqrt(pRe * pRe + pIm * pIm);
      magNorm[m] = (pMag * invZRef) / uMag;
    }
  }

  // Extract true local maxima (standing-wave resonance peaks!) with quadratic sub-bin interpolation
  const peaksHz: number[] = [];
  const peaksMag: number[] = [];
  for (let m = 2; m + 2 < nFreqs; m++) {
    const y0 = magNorm[m - 1];
    const y1 = magNorm[m];
    const y2 = magNorm[m + 1];
    if (y1 > y0 && y1 >= y2 && y1 > magNorm[m - 2] * 1.01 && y1 > magNorm[m + 2] * 1.01 && y1 > 0.35) {
      const denom = y0 - 2 * y1 + y2;
      const delta = Math.abs(denom) > 1e-9 ? Math.max(-0.5, Math.min(0.5, (0.5 * (y0 - y2)) / denom)) : 0;
      const fPeak = fMin + (m + delta) * fStep;
      const pkVal = y1 - 0.25 * (y0 - y2) * delta;
      const minSpacingHz = Math.max(18, Math.min(38, (peaksHz[0] ?? fPeak) * 0.55));
      if (peaksHz.length === 0 || fPeak - peaksHz[peaksHz.length - 1] > minSpacingHz) {
        peaksHz.push(+fPeak.toFixed(2));
        peaksMag.push(+pkVal.toFixed(3));
      } else if (pkVal > peaksMag[peaksMag.length - 1]) {
        peaksHz[peaksHz.length - 1] = +fPeak.toFixed(2);
        peaksMag[peaksMag.length - 1] = +pkVal.toFixed(3);
      }
      if (peaksHz.length >= 7) break;
    }
  }

  const sol: TmmSolution = { fMin, fStep, magNorm, peaksHz, peaksMag };
  tmmCache.set(cacheKey, sol);
  return sol;
}

function sampleImpedanceAt(grid: { fMin: number; fStep: number; magNorm: number[] }, fHz: number): number {
  const arr = grid.magNorm;
  if (arr.length === 0 || !Number.isFinite(fHz)) return 1;
  const pos = (fHz - grid.fMin) / Math.max(1e-6, grid.fStep);
  if (pos <= 0) return arr[0];
  if (pos >= arr.length - 1) {
    const fMax = grid.fMin + (arr.length - 1) * grid.fStep;
    const decay = Math.exp(-Math.max(0, fHz - fMax) / 1800);
    return 1 + (arr[arr.length - 1] - 1) * decay;
  }
  const i0 = Math.floor(pos);
  const frac = pos - i0;
  return arr[i0] * (1 - frac) + arr[i0 + 1] * frac;
}

function collectSubtreeJoints(node: SceneNode, map = new Map<string, SceneJoint>()): Map<string, SceneJoint> {
  for (const j of node.joints ?? []) {
    if (j.name) map.set(j.name, j);
  }
  for (const ch of node.children ?? []) {
    collectSubtreeJoints(ch, map);
  }
  return map;
}

function smoothBlend(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / Math.max(1e-9, edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

// ---------------------------------------------------------------------------
// Public Bore Extraction & Wave-Equation Voice Solver
// ---------------------------------------------------------------------------

const boreWaveguideCache = new Map<string, BoreWaveguideModel>();
const MAX_BORE_WAVEGUIDE_CACHE = 64;

/**
 * Computes the Hirschberg / Gilbert / Myers dimensionless geometric brassiness
 * parameter B = L_eq / L_eff in [0..1] from a bore's radius profile r(x):
 *   L_eq = integral_0^L sqrt(S(0) / S(x)) dx = integral_0^L (r(0) / r(x)) dx
 *
 * Cylindrical / narrow-leadpipe brass bores (trumpet, trombone) yield high B (~0.55..0.95);
 * wide conical horns (flugelhorn, tuba) yield lower B (~0.20..0.48); non-brass exciters yield 0.
 */
export function computeGeometricBrassiness(
  radiiM: readonly number[],
  boreLengthM: number,
  acousticLengthM: number,
  exciter: WindExciterKind,
): number {
  if (exciter !== 'brass_lip') return 0;
  if (!radiiM.length || !Number.isFinite(boreLengthM) || !(boreLengthM > 0)) return 0;
  if (!Number.isFinite(acousticLengthM) || !(acousticLengthM > 0)) return 0;

  const r0 = Math.max(1e-4, Number.isFinite(radiiM[0]) ? radiiM[0] : 0.006);
  const n = radiiM.length;
  const lRef = Math.max(boreLengthM, acousticLengthM);
  if (n === 1) {
    return roundN(Math.max(0, Math.min(1, boreLengthM / lRef)), 10000);
  }

  const dx = boreLengthM / (n - 1);
  let lEq = 0;
  for (let i = 0; i + 1 < n; i++) {
    const ri0 = Math.max(1e-4, Number.isFinite(radiiM[i]) ? radiiM[i] : r0);
    const ri1 = Math.max(1e-4, Number.isFinite(radiiM[i + 1]) ? radiiM[i + 1] : r0);
    // Cap local throat-pinch weighting so a small backbore constriction cannot blow up L_eq
    const w0 = Math.min(1.5, r0 / ri0);
    const w1 = Math.min(1.5, r0 / ri1);
    lEq += 0.5 * (w0 + w1) * dx;
  }
  const b = lEq / lRef;
  return roundN(Math.max(0, Math.min(1, b)), 10000);
}

/**
 * Slices `node`'s 3D bore (primitives + triangle meshes + sculpted holes/baffles)
 * and solves the 2x2 conical acoustic transfer matrix for its input impedance
 * resonances and radiation properties.
 */
export function extractBoreWaveguide(
  node: SceneNode,
  jointPositions?: Record<string, number>,
  sampleRate = DEFAULT_SAMPLE_RATE,
): BoreWaveguideModel | null {
  const spec: WindInstrumentSpec | undefined = node.windInstrument;
  if (!spec) return null;

  const sr = Number.isFinite(sampleRate) && sampleRate > 8000 ? sampleRate : DEFAULT_SAMPLE_RATE;

  const jointByName = (spec.valveJoints?.length || spec.toneholeJoints?.length || spec.slideJoint) ? collectSubtreeJoints(node) : null;
  const resolveJointTravel = (rawQ: number, jDef?: SceneJoint): number => {
    if (!Number.isFinite(rawQ)) return 0;
    if (jDef?.range) {
      const r0 = jDef.range[0] ?? 0;
      const r1 = jDef.range[1] ?? 0;
      if (r0 >= -1e-4 && r1 > 0) return Math.max(0, rawQ);
      if (r1 <= 1e-4 && r0 < 0) return Math.max(0, -rawQ);
    }
    return Math.abs(rawQ);
  };

  // Compute extra tubing length switched in by depressed brass piston/rotary valves (2^(semitones/12))
  let valveLengthRatio = 1.0;
  if (spec.valveJoints?.length && jointPositions) {
    let totalSemitones = 0;
    for (let i = 0; i < spec.valveJoints.length; i++) {
      const vj = spec.valveJoints[i];
      const rawQ = jointPositions[vj.jointName] ?? 0;
      const qVal = resolveJointTravel(rawQ, jointByName?.get(vj.jointName));
      const fullStroke = Math.max(0.003, vj.strokeM ?? 0.012);
      const engage = Math.max(0, Math.min(1, (qVal - fullStroke * 0.35) / (fullStroke * 0.40)));
      totalSemitones += vj.semitones * engage;
    }
    valveLengthRatio = Math.pow(2, totalSemitones / 12);
  }

  // Compute continuous slide bore extension (m) from a MuJoCo slide joint (trombone, slide whistle)
  let slideExtensionM = 0;
  if (spec.slideJoint && jointPositions) {
    const sj = spec.slideJoint;
    const rawQ = jointPositions[sj.jointName] ?? 0;
    const jDef = jointByName?.get(sj.jointName);
    const travelM = sj.direction === 1
      ? Math.max(0, rawQ)
      : sj.direction === -1
        ? Math.max(0, -rawQ)
        : resolveJointTravel(rawQ, jDef);
    const mult = typeof sj.lengthMultiplier === 'number' && Number.isFinite(sj.lengthMultiplier) && sj.lengthMultiplier > 0
      ? sj.lengthMultiplier
      : 1;
    const rawExt = travelM * mult;
    slideExtensionM = typeof sj.maxExtensionM === 'number' && Number.isFinite(sj.maxExtensionM) && sj.maxExtensionM > 0
      ? Math.min(sj.maxExtensionM, rawExt)
      : rawExt;
  }

  // Pre-resolve tonehole open amounts so steady-note 60 Hz frames hit boreWaveguideCache in O(1)
  let holeOpenSig = '';
  let preOpenAmounts: number[] | null = null;
  if (spec.toneholeJoints?.length) {
    preOpenAmounts = new Array<number>(spec.toneholeJoints.length);
    for (let i = 0; i < spec.toneholeJoints.length; i++) {
      const th = spec.toneholeJoints[i];
      const jDef = th.jointName ? jointByName?.get(th.jointName) : undefined;
      const rawQ = jointPositions && th.jointName ? jointPositions[th.jointName] ?? 0 : 0;
      const qVal = resolveJointTravel(rawQ, jDef);
      let openAmount = 0;
      if (jointPositions) {
        if (jDef?.type === 'slide') {
          const maxRange = jDef.range
            ? Math.max(Math.abs(jDef.range[0] ?? 0), Math.abs(jDef.range[1] ?? 0))
            : 0.004;
          const stroke = Math.max(0.0015, maxRange || 0.004);
          openAmount = Math.max(0, Math.min(1, (qVal - stroke * 0.12) / (stroke * 0.53)));
        } else {
          openAmount = Math.max(0, Math.min(1, (qVal - 0.015) / 0.065));
        }
      }
      const roundedOpen = roundN(openAmount, 1000);
      preOpenAmounts[i] = roundedOpen;
      holeOpenSig += `;${th.axialFraction}:${th.diameterMm}:${th.jointName ?? ''}:${roundedOpen}`;
    }
  }

  const wgKey = `${computeBoreGeomSig(node)}|${spec.exciter}|${spec.boreLengthM ?? ''}|${spec.mouthRadiusM ?? ''}|${spec.bellRadiusM ?? ''}|${spec.flareExponent ?? ''}|${sr}|${Math.round(valveLengthRatio * 1e5)}|${Math.round(slideExtensionM * 1e5)}|${holeOpenSig}`;
  const cachedWg = boreWaveguideCache.get(wgKey);
  if (cachedWg) {
    boreWaveguideCache.delete(wgKey);
    boreWaveguideCache.set(wgKey, cachedWg);
    return cachedWg;
  }

  const slice = inspectNodeBoreGeometry(node);
  const dxCell = SPEED_OF_SOUND_WARM_AIR / sr;

  // Always prefer live 3D geometry when sculpted or when spec overrides are omitted!
  const useLiveGeometry = !!node.sculptEdited || !spec.boreLengthM || spec.boreLengthM <= 0.05;
  const rawBoreLengthM = useLiveGeometry ? slice.lengthM : spec.boreLengthM!;

  const nTmmNodes = 36;
  const rawRadii = (!node.sculptEdited && spec.mouthRadiusM !== undefined && spec.bellRadiusM !== undefined)
    ? Array.from({ length: nTmmNodes }, (_, k) => {
        const u = k / (nTmmNodes - 1);
        const flareExp = Math.max(0.5, Math.min(6, spec.flareExponent ?? 2.5));
        const leadTaper = spec.mouthRadiusM! + (spec.bellRadiusM! - spec.mouthRadiusM!) * 0.08 * u;
        return leadTaper + (spec.bellRadiusM! - leadTaper) * Math.pow(u, flareExp);
      })
    : slice.radiiAtStations(nTmmNodes);

  const mouthRadiusM = rawRadii[0] ?? 0.007;
  const bellRadiusM = slice.muteFactor > 0.05
    ? Math.min(...rawRadii.slice(-5))
    : (rawRadii[rawRadii.length - 1] ?? mouthRadiusM);

  const baseBoreLengthM = rawBoreLengthM * valveLengthRatio + slideExtensionM;
  const embEndCorrM = spec.exciter === 'flute_jet' ? 0.85 * mouthRadiusM : 0;
  const acousticLengthM = baseBoreLengthM + 0.61 * bellRadiusM + embEndCorrM;
  const exactCells = Math.max(8, Math.min(MAX_WAVEGUIDE_CELLS, acousticLengthM / dxCell));
  const cellCount = Math.max(8, Math.min(MAX_WAVEGUIDE_CELLS, Math.floor(exactCells)));

  const cellRadii = (!node.sculptEdited && spec.mouthRadiusM !== undefined && spec.bellRadiusM !== undefined)
    ? Array.from({ length: cellCount }, (_, k) => {
        const u = cellCount <= 1 ? 0 : k / (cellCount - 1);
        const flareExp = Math.max(0.5, Math.min(6, spec.flareExponent ?? 2.5));
        const leadTaper = mouthRadiusM + (bellRadiusM - mouthRadiusM) * 0.08 * u;
        return leadTaper + (bellRadiusM - leadTaper) * Math.pow(u, flareExp);
      })
    : slice.radiiAtStations(cellCount);

  const junctionK = new Array<number>(Math.max(0, cellCount - 1));
  for (let i = 0; i + 1 < cellCount; i++) {
    const r0 = cellRadii[i];
    const r1 = cellRadii[i + 1];
    const a0 = r0 * r0;
    const a1 = r1 * r1;
    const k = (a0 - a1) / Math.max(1e-12, a0 + a1);
    junctionK[i] = roundN(k < -0.92 ? -0.92 : k > 0.92 ? 0.92 : k, 100000);
  }

  const neckRadiusM = rawRadii[Math.floor((nTmmNodes - 1) * 0.20)] ?? mouthRadiusM;
  const midRadiusM = rawRadii[Math.floor((nTmmNodes - 1) * 0.72)] ?? neckRadiusM;
  const bodyTaper = midRadiusM / Math.max(1e-4, neckRadiusM);
  const flareRatio = bellRadiusM / Math.max(1e-4, neckRadiusM);
  const boreShape: BoreWaveguideModel['boreShape'] =
    bodyTaper < 1.22
      ? 'cylindrical'
      : flareRatio >= 2.4
        ? 'flared_horn'
        : 'conical';

  const toneholes: ToneholeStation[] = [];
  if (spec.toneholeJoints?.length && preOpenAmounts) {
    for (let i = 0; i < spec.toneholeJoints.length; i++) {
      const th = spec.toneholeJoints[i];
      const frac = Math.max(0.1, Math.min(0.94, th.axialFraction));
      const cellIdx = Math.max(1, Math.min(cellCount - 2, Math.round(frac * (cellCount - 1))));
      const rBore = cellRadii[cellIdx] ?? 0.0075;
      const rHole = Math.max(0.0015, (th.diameterMm || 7) / 2000);
      const tEff = 0.0035 + 1.5 * rHole;
      const kRef = (2 * Math.PI * 300) / SPEED_OF_SOUND_WARM_AIR;
      const zRatio = (kRef * tEff * rBore * rBore) / (rHole * rHole);
      const shunt = -1 / (1 + 2 * zRatio);
      toneholes.push({
        cellIndex: cellIdx,
        axialFraction: frac,
        radiusMm: roundN(rHole * 1000, 10),
        shuntCoeff: roundN(Math.max(-0.85, Math.min(-0.08, shunt)), 10000),
        keyJointName: th.jointName,
        openAmount: preOpenAmounts[i],
      });
    }
  }

  let breachFactor = 0;
  for (const h of slice.transverseHoles) {
    // If a carved CSG fingerhole is directly covered by an authored padded key / fingerpad,
    // let the pad's live `openAmount` govern it instead of double-counting as an unpadded leak.
    const coveredByPad = toneholes.some(
      (th) => !th.fromGeometry && Math.abs(th.axialFraction - h.axialFraction) < 0.035,
    );
    if (coveredByPad) continue;
    const cellIdx = Math.max(1, Math.min(cellCount - 2, Math.round(h.axialFraction * (cellCount - 1))));
    const rBore = cellRadii[cellIdx] ?? 0.0075;
    const tEff = h.wallM + 1.5 * h.radiusM;
    const kRef = (2 * Math.PI * 300) / SPEED_OF_SOUND_WARM_AIR;
    const zRatio = (kRef * tEff * rBore * rBore) / (h.radiusM * h.radiusM);
    const shunt = -1 / (1 + 2 * zRatio);
    toneholes.push({
      cellIndex: cellIdx,
      axialFraction: h.axialFraction,
      radiusMm: +(h.radiusM * 1000).toFixed(1),
      shuntCoeff: +Math.max(-0.85, Math.min(-0.08, shunt)).toFixed(4),
      openAmount: 1,
      fromGeometry: true,
    });
    breachFactor = Math.min(1, breachFactor + Math.min(0.85, (h.radiusM / Math.max(0.004, rBore)) * 0.9));
  }
  toneholes.sort((a, b) => a.cellIndex - b.cellIndex);

  const tmm = solveConicalBoreTMM(
    rawRadii,
    baseBoreLengthM,
    toneholes,
    spec.exciter === 'flute_jet',
    slice.muteFactor,
  );

  // Detect non-tubular 3D cavities (ocarinas, globular whistles, branched horns, asymmetric sculpted chambers)
  // while keeping all standard 1D tubular bores (cylinders, cones, flared/folded brass horns) on the KL ladder.
  const z0Mouth = characteristicImpedance(mouthRadiusM);
  let boreMode: 'kl_ladder' | 'reflection' = 'kl_ladder';
  let nonTubularKind: BoreWaveguideModel['nonTubularKind'];
  let reflectionIr: Float32Array | undefined;
  let characteristicImpedanceZ0 = z0Mouth;
  let effectiveTmm = tmm;

  const isExplicitTubular =
    spec.exciter === 'flap_valve' ||
    spec.exciter === 'free_reed' ||
    !!spec.slideJoint ||
    !!node.isTube ||
    slice.hasHollowFoldedMesh ||
    (!node.sculptEdited &&
      spec.boreLengthM !== undefined &&
      spec.mouthRadiusM !== undefined &&
      spec.bellRadiusM !== undefined);

  if (!isExplicitTubular) {
    // 1. Check for diverging multi-branch horn (2+ non-coaxial branches separated by > 22 deg)
    let hasDivergingBranches = false;
    if (slice.branchSegments.length >= 2) {
      for (let i = 0; i < slice.branchSegments.length && !hasDivergingBranches; i++) {
        const a = slice.branchSegments[i].axis;
        for (let j = i + 1; j < slice.branchSegments.length; j++) {
          const b = slice.branchSegments[j].axis;
          const absDot = Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2]);
          if (absDot < 0.927) {
            hasDivergingBranches = true;
            break;
          }
        }
      }
    }

    // 2. Check for globular / ocarina / Helmholtz cavity (sphere/ellipsoid, compact aspect, or strong interior bulge)
    let maxInteriorR = 0;
    let minInteriorR = Infinity;
    let maxOverallR = 0;
    for (let k = 0; k < rawRadii.length; k++) {
      const r = rawRadii[k];
      if (r > maxOverallR) maxOverallR = r;
      if (k >= Math.floor(rawRadii.length * 0.2) && k <= Math.floor(rawRadii.length * 0.8)) {
        if (r > maxInteriorR) maxInteriorR = r;
        if (r < minInteriorR) minInteriorR = r;
      }
    }
    const endMaxR = Math.max(mouthRadiusM, bellRadiusM);
    const hasInteriorBulge = maxInteriorR > endMaxR * 1.45 && maxInteriorR >= 0.012;
    const isCompactCavity =
      baseBoreLengthM / Math.max(1e-4, 2 * maxOverallR) < 2.8 &&
      maxOverallR >= 0.014 &&
      (slice.hasGlobularPrimitive || hasInteriorBulge);

    // 3. Check for non-monotonic sculpted chamber (bulge + constriction inside a sculpted mesh)
    const isNonMonotonicSculpted =
      !!node.sculptEdited &&
      maxInteriorR > Math.max(1e-4, minInteriorR) * 1.45 &&
      maxInteriorR > endMaxR * 1.25;

    if (hasDivergingBranches) {
      boreMode = 'reflection';
      nonTubularKind = 'branched_horn';
      // Partition segments into a common stem (longest or first) + parallel branches
      const segs = slice.branchSegments.slice().sort((a, b) => a.radiusM - b.radiusM);
      const stemSeg = segs[0];
      const stemLen = Math.max(0.03, stemSeg.lengthM * 0.6);
      const branches: BranchedHornBranch[] = segs.slice(1).map((s) => ({
        lengthM: Math.max(0.04, s.lengthM),
        entryRadiusM: Math.max(0.003, stemSeg.radiusM),
        exitRadiusM: Math.max(0.004, s.radiusM),
        closedEnd: false,
      }));
      if (branches.length === 1) {
        // Two diverging cylinders form a Y-junction: split the stem remainder as the second branch
        branches.push({
          lengthM: Math.max(0.04, stemSeg.lengthM * 0.55),
          entryRadiusM: Math.max(0.003, stemSeg.radiusM),
          exitRadiusM: Math.max(0.004, bellRadiusM),
          closedEnd: false,
        });
      }
      const brParams: BranchedHornParams = {
        stemLengthM: stemLen,
        mouthRadiusM,
        junctionRadiusM: Math.max(mouthRadiusM, stemSeg.radiusM),
        branches,
        stemHoles: toneholes
          .filter((th) => th.openAmount > 0.02)
          .map((th) => ({
            axialFraction: th.axialFraction,
            radiusM: th.radiusMm / 1000,
            openAmount: th.openAmount,
          })),
        muteFactor: slice.muteFactor,
      };
      const evalBr = (omega: number) => computeBranchedHornImpedance(omega, brParams);
      const refl = computeReflectionIrFromImpedance(evalBr, z0Mouth, {
        sampleRate: sr,
        tapCount: DEFAULT_REFLECTION_TAPS,
      });
      reflectionIr = refl.ir;
      characteristicImpedanceZ0 = refl.z0;
      effectiveTmm = extractImpedanceResonancePeaks(evalBr, z0Mouth, spec.exciter === 'flute_jet');
    } else if (slice.hasGlobularPrimitive || hasInteriorBulge || isCompactCavity) {
      boreMode = 'reflection';
      nonTubularKind = 'globular_cavity';
      // Integrate internal cavity volume V = integral_0^L pi * r(s)^2 ds
      const ds = baseBoreLengthM / Math.max(1, rawRadii.length - 1);
      let volumeM3 = 0;
      for (let k = 0; k + 1 < rawRadii.length; k++) {
        const r0 = rawRadii[k];
        const r1 = rawRadii[k + 1];
        volumeM3 += (Math.PI * ds / 3) * (r0 * r0 + r0 * r1 + r1 * r1);
      }
      const effMouthR = spec.mouthRadiusM ?? Math.min(mouthRadiusM, Math.max(0.004, maxOverallR * 0.28));
      const cavParams: HelmholtzCavityParams = {
        volumeM3: Math.max(1e-5, volumeM3),
        mouthRadiusM: effMouthR,
        cavitySpanM: baseBoreLengthM,
        exciter: spec.exciter,
        holes: toneholes
          .filter((th) => th.openAmount > 0.02)
          .map((th) => ({
            radiusM: th.radiusMm / 1000,
            openAmount: th.openAmount,
          })),
        exitRadiusM: bellRadiusM,
        muteFactor: slice.muteFactor,
      };
      const z0Cav = cavityReferenceImpedance(cavParams);
      const evalCav = (omega: number) => computeHelmholtzCavityImpedance(omega, cavParams);
      const refl = computeReflectionIrFromImpedance(evalCav, z0Cav, {
        sampleRate: sr,
        tapCount: DEFAULT_REFLECTION_TAPS,
      });
      reflectionIr = refl.ir;
      characteristicImpedanceZ0 = refl.z0;
      effectiveTmm = extractImpedanceResonancePeaks(evalCav, z0Cav, spec.exciter === 'flute_jet');
    } else if (isNonMonotonicSculpted) {
      boreMode = 'reflection';
      nonTubularKind = 'sculpted_chamber';
      const refl = computeTmmReflectionIr(
        rawRadii,
        baseBoreLengthM,
        toneholes,
        spec.exciter === 'flute_jet',
        slice.muteFactor,
        { sampleRate: sr, tapCount: DEFAULT_REFLECTION_TAPS },
      );
      reflectionIr = refl.ir;
      characteristicImpedanceZ0 = refl.z0;
    }
  }

  let resonantModesHz = effectiveTmm.peaksHz;
  if (resonantModesHz.length === 0) {
    const f1 = SPEED_OF_SOUND_WARM_AIR / ((boreShape === 'cylindrical' && spec.exciter !== 'flute_jet' ? 4 : 2) * acousticLengthM);
    resonantModesHz = boreShape === 'cylindrical' && spec.exciter !== 'flute_jet'
      ? [+f1.toFixed(2), +(3 * f1).toFixed(2), +(5 * f1).toFixed(2)]
      : [+f1.toFixed(2), +(2 * f1).toFixed(2), +(3 * f1).toFixed(2), +(4 * f1).toFixed(2)];
  }

  const bellCutoffHz = +Math.min(
    12000,
    Math.max(420, SPEED_OF_SOUND_WARM_AIR / (2 * Math.PI * Math.max(0.004, bellRadiusM))),
  ).toFixed(1);

  const brassiness = computeGeometricBrassiness(
    rawRadii,
    baseBoreLengthM,
    acousticLengthM,
    spec.exciter,
  );

  // Derive single-reed radiation & cane-reed cantilever acoustics directly from the 3D object:
  //   1. Benade tonehole-lattice cutoff f_c = (c / 2pi) * sqrt(a^2 / (2s * b^2 * t_eff))
  //   2. Bell flare radiation formant Q from bellRadiusM / neckRadiusM
  //   3. Open-tonehole radiation coupling from 3D hole-to-bore radius ratio (a / b)
  //   4. Euler-Bernoulli cane-reed cantilever cutoff & slit-width air turbulence from any 3D reed geom
  let toneholeCutoffHz: number | undefined;
  let reedFormantQ: number | undefined;
  let shuntRadScale: number | undefined;
  let reedCutoffHz: number | undefined;
  let reedAirScale: number | undefined;

  if (spec.exciter === 'reed' || spec.exciter === 'double_reed') {
    const meanBoreR = Math.max(0.003, 0.5 * (mouthRadiusM + neckRadiusM));
    let meanHoleR = 0;
    let holeCount = 0;
    let minFrac = 1;
    let maxFrac = 0;
    for (let i = 0; i < toneholes.length; i++) {
      const rH = Math.max(0.001, toneholes[i].radiusMm / 1000);
      meanHoleR += rH;
      holeCount++;
      if (toneholes[i].axialFraction < minFrac) minFrac = toneholes[i].axialFraction;
      if (toneholes[i].axialFraction > maxFrac) maxFrac = toneholes[i].axialFraction;
    }
    if (spec.exciter === 'double_reed') {
      // Double-reed nasal formant scales from 3D bore length & mouth radius:
      // ~1150-1350 Hz for oboe (L ~ 0.60 m), ~480-580 Hz for bassoon (L ~ 2.5 m).
      const geomFormant = 920 / Math.max(0.45, Math.pow(Math.max(0.20, baseBoreLengthM), 0.55));
      toneholeCutoffHz = +Math.max(450, Math.min(1550, geomFormant)).toFixed(1);
      shuntRadScale = holeCount > 0
        ? +Math.max(0.08, Math.min(0.30, 0.22 * ((meanHoleR / holeCount) / meanBoreR))).toFixed(4)
        : 0.16;
      reedFormantQ = +Math.max(1.5, Math.min(2.2, 1.75 + 0.15 * Math.min(3.0, Math.max(0, flareRatio - 1.0)))).toFixed(3);
    } else if (holeCount > 0) {
      meanHoleR /= holeCount;
      const spacing2s = holeCount >= 2
        ? Math.max(0.014, ((maxFrac - minFrac) * baseBoreLengthM) / (holeCount - 1))
        : Math.max(0.025, baseBoreLengthM * 0.08);
      const tEff = 0.0035 + 1.5 * meanHoleR;
      const fLattice =
        (SPEED_OF_SOUND_WARM_AIR / (2 * Math.PI)) *
        Math.sqrt((meanHoleR * meanHoleR) / Math.max(1e-12, spacing2s * meanBoreR * meanBoreR * tEff));
      // Acoustic chalumeau radiation formant combines the 3D tonehole lattice cutoff & 3D bell cutoff
      const fCombined = Math.sqrt(Math.max(160000, fLattice * bellCutoffHz)) * 0.86;
      toneholeCutoffHz = +Math.max(420, Math.min(2600, fCombined)).toFixed(1);
      shuntRadScale = +Math.max(0.06, Math.min(0.28, 0.20 * (meanHoleR / meanBoreR))).toFixed(4);
      reedFormantQ = +Math.max(0.85, Math.min(1.45, 0.85 + 0.18 * Math.min(3.0, Math.max(0, flareRatio - 1.0)))).toFixed(3);
    } else {
      toneholeCutoffHz = +Math.max(420, Math.min(2600, bellCutoffHz * 0.86)).toFixed(1);
      shuntRadScale = 0.14;
      reedFormantQ = +Math.max(0.85, Math.min(1.45, 0.85 + 0.18 * Math.min(3.0, Math.max(0, flareRatio - 1.0)))).toFixed(3);
    }

    // Inspect 3D reed geom (e.g. `cane_reed` / `double_reed` box) for cantilever cutoff & slit air coupling
    const reedGeom = node.geoms?.find((g) => g.name && /reed/i.test(g.name) && g.size && g.size.length >= 3);
    if (reedGeom && reedGeom.size) {
      // MuJoCo box size is half-extents: sort descending to get [length, width, thickness] regardless of axis
      const dims = [
        Math.abs(reedGeom.size[0]) * 2,
        Math.abs(reedGeom.size[1]) * 2,
        Math.abs(reedGeom.size[2]) * 2,
      ].sort((a, b) => b - a);
      const reedLenM = Math.max(0.015, Math.min(0.12, dims[0]));
      const reedWidthM = Math.max(0.004, Math.min(0.030, dims[1]));
      const reedButtThickM = Math.max(0.0004, Math.min(0.006, dims[2]));
      // Tapered cane reed: free vibrating tip length ~35% of reed length, tip thickness ~12% of butt,
      // longitudinal wave speed c_L = sqrt(E_cane / rho_cane) ~ 4470 m/s, taper stiffness factor ~2.1
      const freeLenM = reedLenM * 0.35;
      const tipThickM = reedButtThickM * 0.12;
      const fCantilever = 0.1615 * 4470 * 2.1 * (tipThickM / Math.max(1e-6, freeLenM * freeLenM));
      reedCutoffHz = +Math.max(
        spec.exciter === 'double_reed' ? 1400 : 700,
        Math.min(3800, spec.exciter === 'double_reed' ? fCantilever * 1.35 : fCantilever),
      ).toFixed(1);
      const slitRatio = reedWidthM / Math.max(0.012, 2 * Math.PI * mouthRadiusM);
      reedAirScale = +Math.max(0.001, Math.min(0.009, (spec.exciter === 'double_reed' ? 0.020 : 0.017) * slitRatio)).toFixed(5);
    } else {
      reedCutoffHz = spec.exciter === 'double_reed' ? 2350 : 1550;
      reedAirScale = spec.exciter === 'double_reed' ? 0.0042 : 0.0032;
    }
  } else if (spec.exciter === 'free_reed') {
    // Harmonica / accordion comb cavity formant & brass reed-slot air chiff
    toneholeCutoffHz = +Math.max(900, Math.min(2400, bellCutoffHz * 0.72)).toFixed(1);
    reedFormantQ = 1.35;
    reedCutoffHz = 2800;
    reedAirScale = 0.0055;
  }

  // Derive brass mouthpiece cup acoustics (Helmholtz cup cutoff & lip Q) from 3D cup/shank geoms
  let mouthpieceCupHz: number | undefined;
  let lipQ: number | undefined;
  if (spec.exciter === 'brass_lip') {
    const cupGeom = node.geoms?.find((g) => g.name && /mp_cup|mouthpiece_cup|\bcup\b/i.test(g.name) && g.size && g.size.length >= 2);
    const shankGeom = node.geoms?.find((g) => g.name && /mp_shank|throat|shank/i.test(g.name) && g.size && g.size.length >= 2);
    if (cupGeom && cupGeom.size) {
      let cupVolM3: number;
      let cupRadiusM: number;
      let cupDepthM: number;
      if (cupGeom.type === 'cylinder') {
        cupRadiusM = Math.max(0.004, Math.min(0.035, Math.abs(cupGeom.size[0])));
        cupDepthM = Math.max(0.004, Math.min(0.060, Math.abs(cupGeom.size[1]) * 2));
        // Parabolic/hemispherical inner cup cavity occupies ~50% of the outer brass cup cylinder volume
        cupVolM3 = 0.5 * Math.PI * cupRadiusM * cupRadiusM * cupDepthM;
      } else if (cupGeom.type === 'sphere' || cupGeom.type === 'ellipsoid') {
        const rx = Math.max(0.004, Math.abs(cupGeom.size[0]));
        const ry = Math.max(0.004, Math.abs(cupGeom.size[1] ?? rx));
        const rz = Math.max(0.004, Math.abs(cupGeom.size[2] ?? rx));
        cupRadiusM = 0.5 * (rx + ry);
        cupDepthM = rz;
        cupVolM3 = (2 / 3) * Math.PI * rx * ry * rz;
      } else {
        const sx = Math.max(0.004, Math.abs(cupGeom.size[0]) * 2);
        const sy = Math.max(0.004, Math.abs(cupGeom.size[1]) * 2);
        const sz = Math.max(0.004, Math.abs(cupGeom.size[2] ?? cupGeom.size[1]) * 2);
        cupRadiusM = 0.25 * (sx + sy);
        cupDepthM = sz;
        cupVolM3 = 0.5 * sx * sy * sz;
      }
      const throatR = shankGeom && shankGeom.size
        ? Math.max(0.0014, Math.min(mouthRadiusM, Math.abs(shankGeom.size[0]) * 0.58))
        : Math.max(0.0016, mouthRadiusM * 0.72);
      const shankLen = shankGeom && shankGeom.size && shankGeom.size.length >= 2
        ? Math.max(0.006, Math.min(0.06, Math.abs(shankGeom.size[1]) * 2))
        : 0.018;
      const aThroat = Math.PI * throatR * throatR;
      const lEff = shankLen + 1.5 * throatR;
      const fCupHelmholtz =
        (SPEED_OF_SOUND_WARM_AIR / (2 * Math.PI)) *
        Math.sqrt(aThroat / Math.max(1e-11, cupVolM3 * lEff));
      mouthpieceCupHz = +Math.max(850, Math.min(5400, fCupHelmholtz * 2.0)).toFixed(1);
      lipQ = +Math.max(9.0, Math.min(18.0, 10.0 + 4.0 * (cupDepthM / Math.max(0.004, cupRadiusM)))).toFixed(2);
    }
  }

  // Derive flute / recorder / ocarina air-jet transit length from 3D labium/embouchure window CSG cut
  let labiumLengthM: number | undefined;
  if (spec.exciter === 'flute_jet') {
    const labiumGeom = node.geoms?.find(
      (g) =>
        g.csg === 'difference' &&
        g.name &&
        /labium|window|embouchure|fipple/i.test(g.name) &&
        g.size &&
        g.size.length >= 2,
    );
    if (labiumGeom && labiumGeom.size) {
      if (labiumGeom.type === 'cylinder') {
        labiumLengthM = +Math.max(0.0025, Math.min(0.025, Math.abs(labiumGeom.size[0]) * 2)).toFixed(5);
      } else {
        // For a box cut through the wall, the jet crosses the smallest horizontal aperture span
        const s0 = Math.abs(labiumGeom.size[0]) * 2;
        const s1 = Math.abs(labiumGeom.size[1]) * 2;
        labiumLengthM = +Math.max(0.0025, Math.min(0.025, Math.min(s0, s1))).toFixed(5);
      }
    }
  }

  const model: BoreWaveguideModel = {
    nodeId: node.id,
    exciter: spec.exciter,
    lengthM: roundN(baseBoreLengthM, 10000),
    mouthRadiusM: roundN(mouthRadiusM, 100000),
    bellRadiusM: roundN(bellRadiusM, 100000),
    cellCount,
    exactCells: roundN(exactCells, 10000),
    sampleRate: sr,
    junctionK,
    bellCutoffHz,
    boreShape,
    toneholes,
    resonantModesHz,
    modeImpedancePeaks: effectiveTmm.peaksMag,
    impedanceGrid: { fMin: effectiveTmm.fMin, fStep: effectiveTmm.fStep, magNorm: effectiveTmm.magNorm },
    muteFactor: slice.muteFactor,
    breachFactor: roundN(breachFactor, 1000),
    boreMode,
    nonTubularKind,
    reflectionIr,
    characteristicImpedanceZ0: roundN(characteristicImpedanceZ0, 100),
    brassiness,
    toneholeCutoffHz,
    reedFormantQ,
    shuntRadScale,
    reedCutoffHz,
    reedAirScale,
    mouthpieceCupHz,
    lipQ,
    labiumLengthM,
  };

  if (boreWaveguideCache.size >= MAX_BORE_WAVEGUIDE_CACHE) {
    const oldest = boreWaveguideCache.keys().next().value;
    if (oldest !== undefined) boreWaveguideCache.delete(oldest);
  }
  boreWaveguideCache.set(wgKey, model);
  return model;
}

export interface PlayableWindVoiceInput {
  exciter: WindExciterKind;
  boreShape?: 'cylindrical' | 'conical' | 'flared_horn';
  resonantModesHz?: number[];
  modeImpedancePeaks?: number[];
  impedanceGrid?: { fMin: number; fStep: number; magNorm: number[] };
  muteFactor?: number;
  breachFactor?: number;
  bellCutoffHz: number;
  exactCells?: number;
  cellCount?: number;
  brassiness?: number;
  toneholeCutoffHz?: number;
  freeReedBendCents?: number;
  doubleReedNasality?: number;
}

export interface SolvedPlayableWindVoice {
  active: boolean;
  pitchHz: number;
  modeIndex: number;
  amplitude: number;
  drive: number;
  formantHz: number;
  formantGainDb: number;
  formantQ: number;
  bellLowpassHz: number;
  bellQ: number;
  noiseGain: number;
  /** Coherent impulse-train phase alignment (0 = dispersed musical horn phase; 1 = autonomous relaxation slap-valve!). */
  phaseCoherence?: number;
  /** Audio-rate per-cycle air-puff modulation depth on turbulent jet noise (for sub-resonant autonomous flap valves). */
  puffGateDepth?: number;
  /** Aero-elastic lip/flap flutter rate (Hz) and depth fraction. */
  flutterHz?: number;
  flutterFrac?: number;
  /** Audio-rate liquid/compliant formant sweep rate (Hz) and excursion (Hz) for wet squelch resonances. */
  squelchRateHz?: number;
  squelchSweepHz?: number;
  /** Normalized harmonic amplitudes H_1..H_N computed directly from Z_in(n * f_0) & radiation! */
  harmonicWeights: number[];
}

/**
 * Pure physical acoustics solver mapping a bore's TMM input-impedance curve
 * `Z_in(f)`, `resonantModesHz`, `muteFactor`, and `breachFactor` to its locked
 * playing frequency and radiated harmonic Fourier spectrum `H_1..H_N`.
 */
export function solvePlayableWindVoice(
  bore: PlayableWindVoiceInput,
  breathKPa: number,
  embouchureHz: number,
): SolvedPlayableWindVoice {
  const bShape = bore.boreShape ?? (bore.exciter === 'brass_lip' ? 'flared_horn' : 'cylindrical');
  const rawMute = bore.muteFactor ?? 0;
  const rawBreach = bore.breachFactor ?? 0;
  const mute = Number.isFinite(rawMute) ? Math.max(0, Math.min(1, rawMute)) : 0;
  const breach = Number.isFinite(rawBreach) ? Math.max(0, Math.min(1, rawBreach)) : 0;

  let modes = (bore.resonantModesHz ?? []).filter((m) => Number.isFinite(m) && m > 16);
  if (modes.length === 0) {
    const rawCells = bore.exactCells ?? bore.cellCount ?? 32;
    const cells = Number.isFinite(rawCells) && rawCells > 0 ? Math.max(8, rawCells) : 32;
    const effLenM = (cells * SPEED_OF_SOUND_WARM_AIR) / DEFAULT_SAMPLE_RATE;
    if (bore.exciter === 'flute_jet' || bShape !== 'cylindrical') {
      const fBase = SPEED_OF_SOUND_WARM_AIR / (2 * effLenM);
      modes = [1, 2, 3, 4, 5, 6].map((n) => n * fBase * (bShape === 'flared_horn' && n === 1 ? 0.88 : 1));
    } else {
      const f1 = SPEED_OF_SOUND_WARM_AIR / (4 * effLenM);
      modes = [f1, 3 * f1, 5 * f1, 7 * f1];
    }
  }

  const safeBreath = Number.isFinite(breathKPa) ? breathKPa : 0;
  const baseThreshold = bore.exciter === 'double_reed' ? 0.42 : 0.22;
  const thresholdKPa = baseThreshold + 0.18 * breach;
  if (!(safeBreath > thresholdKPa) || modes.length === 0) {
    return {
      active: false,
      pitchHz: bore.exciter === 'free_reed' || bore.exciter === 'flap_valve'
        ? (Number.isFinite(embouchureHz) && embouchureHz > 0 ? embouchureHz : modes[0] ?? 261.63)
        : (modes[0] ?? 261.63),
      modeIndex: 0,
      amplitude: 0,
      drive: 0.35,
      formantHz: 850,
      formantGainDb: 3,
      formantQ: 1.2,
      bellLowpassHz: 900,
      bellQ: 0.8,
      noiseGain: 0,
      harmonicWeights: [1, 0.3, 0.15, 0.05],
    };
  }

  const bNorm = Math.max(0, Math.min(1.35, (safeBreath - thresholdKPa) / 3.8));
  const defaultEmb = bore.exciter === 'flap_valve' ? 55 : bore.exciter === 'free_reed' ? 440 : 330;
  const embHz = Math.max(
    16,
    Math.min(2400, Number.isFinite(embouchureHz) && embouchureHz > 0 ? embouchureHz : defaultEmb),
  );

  let modeIdx = 0;
  let pitchHz: number;
  let autonomousFlap = 0;

  if (bore.exciter === 'flap_valve') {
    autonomousFlap = 1.0;
    pitchHz = embHz;
  } else if (bore.exciter === 'free_reed') {
    // Metal cantilever free reed: pitch governed primarily by embouchureHz with
    // breath-pressure-driven downward pitch bending (up to freeReedBendCents, default 120 cents).
    const maxBendCents = Math.max(0, Math.min(300, Number.isFinite(bore.freeReedBendCents) ? bore.freeReedBendCents! : 120));
    const bendNorm = Math.max(0, Math.min(1, (safeBreath - 1.5) / 5.0));
    pitchHz = embHz * Math.pow(2, -(maxBendCents * bendNorm) / 1200);
  } else if (bore.exciter === 'brass_lip') {
    const fBore1 = modes[0] ?? 330;
    autonomousFlap = Math.max(0, Math.min(1, (0.68 * fBore1 - embHz) / Math.max(10, 0.32 * fBore1)));

    let bestScore = -Infinity;
    for (let i = 0; i < modes.length; i++) {
      const distOct = Math.abs(Math.log2(modes[i] / embHz));
      const rawPeak = bore.modeImpedancePeaks?.[i];
      const peakStrength = Number.isFinite(rawPeak) ? rawPeak! : 8;
      const score = -distOct * 4.5 + 0.18 * Math.log2(Math.max(1.2, peakStrength));
      if (score > bestScore) {
        bestScore = score;
        modeIdx = i;
      }
    }
    const baseModeHz = modes[modeIdx];
    const pullOct = Math.max(-0.013, Math.min(0.013, 0.08 * Math.log2(embHz / baseModeHz)));
    const entrainedHz = baseModeHz * Math.pow(2, pullOct);
    pitchHz = (1 - autonomousFlap) * entrainedHz + autonomousFlap * embHz;
  } else if (bore.exciter === 'flute_jet') {
    const jetTargetHz = embHz * (0.82 + 0.32 * bNorm);
    if (modes.length > 2 && jetTargetHz > modes[1] * 1.38) modeIdx = 2;
    else if (modes.length > 1 && jetTargetHz > modes[0] * 1.55) modeIdx = 1;
    pitchHz = modes[modeIdx];
  } else {
    if (modes.length > 1 && embHz > modes[0] * 2.35) {
      modeIdx = 1;
    }
    pitchHz = modes[modeIdx];
  }

  pitchHz = Math.max(16, Math.min(3500, Number.isFinite(pitchHz) ? pitchHz : 261.63));
  const rawBellCut = bore.bellCutoffHz;
  const bellCut = Math.max(420, Math.min(8000, Number.isFinite(rawBellCut) && rawBellCut > 0 ? rawBellCut : 1500));

  const flapBlend = bore.exciter === 'flap_valve' ? 1.0 : smoothBlend(0.05, 0.45, autonomousFlap);
  const nMaxHarm = flapBlend > 0.001 ? 26 : 10;
  const harmonicWeights: number[] = [];
  const rawPeakFund = bore.modeImpedancePeaks?.[modeIdx];
  const zFund = bore.impedanceGrid
    ? Math.max(1.5, sampleImpedanceAt(bore.impedanceGrid, pitchHz))
    : (Number.isFinite(rawPeakFund) ? rawPeakFund! : 10);

  const hornQHealth = Math.max(0.35, Math.min(1.15, Math.log10(1 + zFund) / 1.15)) * (1 - 0.24 * breach);
  const qHealth = (1 - flapBlend) * hornQHealth + flapBlend * (0.98 - 0.10 * breach);
  const spoutFormantHz = Math.max(420, Math.min(1350, (modes[0] ?? 760) * 0.78));

  for (let n = 1; n <= nMaxHarm; n++) {
    const fn = n * pitchHz;
    // Flap-valve Rosenberg sawtooth-pulse spectrum
    let wFlap = 0;
    if (flapBlend > 0.001) {
      const sawPulse = Math.pow(n, -0.50) * Math.exp(-0.0028 * (n - 1) * (n - 1));
      const df = (fn - spoutFormantHz) / (spoutFormantHz * (0.48 + 0.25 * breach));
      const formantBoost = 1 + 1.6 * Math.exp(-0.5 * df * df);
      const zn = bore.impedanceGrid ? sampleImpedanceAt(bore.impedanceGrid, fn) : 2.5;
      const tmmShape = 0.72 + 0.28 * Math.min(1.5, zn / 3.0);
      const muteTiltFlap = mute > 0.02
        ? (n <= 2 ? 1 - 0.55 * mute : 1 + 0.9 * mute * Math.exp(-0.03 * (n - 7) * (n - 7)))
        : 1.0;
      wFlap = Math.max(0.003, sawPulse * formantBoost * tmmShape * muteTiltFlap);
    }

    // Entrained bore-mode harmonic spectrum
    let wBore = 0;
    if (flapBlend < 0.999) {
      let zCoop: number;
      if (bore.impedanceGrid) {
        const zn = sampleImpedanceAt(bore.impedanceGrid, fn);
        zCoop = Math.min(1.45, zn / Math.max(2.0, zFund));
      } else if (bShape === 'cylindrical' && bore.exciter === 'reed') {
        zCoop = n % 2 === 1 ? 1.0 / Math.sqrt(n) : 0.06;
      } else {
        zCoop = 1.0 / Math.pow(n, 0.45);
      }

      const exciterFalloff =
        bore.exciter === 'flute_jet'
          ? Math.pow(n, -1.85)
          : bore.exciter === 'brass_lip'
            ? Math.exp((-0.085 * (n - 1) * (n - 1)) / Math.max(0.45, 0.55 + 0.65 * bNorm))
            : bore.exciter === 'double_reed'
              ? Math.pow(n, -0.72)
              : bore.exciter === 'free_reed'
                ? Math.pow(n, -0.78)
                : Math.pow(n, -1.05);

      const doubleFormBoost = bore.exciter === 'double_reed'
        ? (() => {
            const fNasal = bore.toneholeCutoffHz && bore.toneholeCutoffHz > 0 ? bore.toneholeCutoffHz : 1220;
            const nasality = Math.max(0.3, Math.min(2.0, Number.isFinite(bore.doubleReedNasality) ? bore.doubleReedNasality! : 1.0));
            const df = (fn - fNasal) / (fNasal * 0.34);
            return 1 + 1.35 * nasality * Math.exp(-0.5 * df * df);
          })()
        : 1.0;

      const radHighpass = fn / Math.hypot(fn, bellCut * (0.48 - 0.15 * breach));
      const muteTiltBore = mute > 0.02
        ? (n === 1 ? 1 - 0.52 * mute : 1 + mute * 1.15 * Math.exp(-0.18 * (n - 3.5) * (n - 3.5)))
        : 1.0;

      const rawWBore = n === 1
        ? Math.max(0.25, muteTiltBore)
        : exciterFalloff * doubleFormBoost * (0.16 + 0.95 * zCoop) * (0.55 + 0.65 * radHighpass) * muteTiltBore;
      wBore = n <= 10 ? Math.max(0.001, rawWBore) : rawWBore * Math.exp(-0.4 * (n - 10));
    }

    const w = (1 - flapBlend) * wBore + flapBlend * wFlap;
    harmonicWeights.push(roundN(w > 0.001 ? w : 0.001, 10000));
  }

  let maxW = 1e-6;
  for (let i = 0; i < harmonicWeights.length; i++) {
    if (harmonicWeights[i] > maxW) maxW = harmonicWeights[i];
  }
  const invMaxW = 1 / maxW;
  for (let i = 0; i < harmonicWeights.length; i++) {
    harmonicWeights[i] = roundN(harmonicWeights[i] * invMaxW, 10000);
  }

  const rawBlowAmp = 0.24 * Math.tanh(bNorm * 1.35);
  const amp = rawBlowAmp * qHealth * (1 - 0.20 * mute);

  if (bore.exciter === 'brass_lip' || bore.exciter === 'flap_valve') {
    // Entrained brass parameters
    const brassBaseFormant = Math.max(720, Math.min(1280, 520 + pitchHz * 1.35));
    const brassFormantHz = brassBaseFormant * (1 - mute) + Math.min(2250, brassBaseFormant * 1.85) * mute;
    const brassAmp = amp * 1.08;
    const brassDrive = 0.54 + 0.34 * bNorm * qHealth;
    const brassFormantDb = 5.0 + 4.5 * mute - 1.5 * breach;
    const brassFormantQ = 1.2 + 2.2 * mute;
    const brassBellLpHz = Math.max(
      620,
      Math.min(2850, Math.min(bellCut * (1.9 + 0.6 * mute + 0.4 * breach), pitchHz * (1.75 + 2.8 * bNorm))),
    );
    const brassBellQ = 1.05 + 1.1 * mute;
    const brassNoise = rawBlowAmp * (0.016 + 0.16 * breach + 0.04 * mute);

    if (flapBlend <= 0.001) {
      return {
        active: true,
        pitchHz: +pitchHz.toFixed(2),
        modeIndex: modeIdx,
        amplitude: +brassAmp.toFixed(4),
        drive: +brassDrive.toFixed(4),
        formantHz: +brassFormantHz.toFixed(1),
        formantGainDb: +brassFormantDb.toFixed(2),
        formantQ: +brassFormantQ.toFixed(2),
        bellLowpassHz: +brassBellLpHz.toFixed(1),
        bellQ: +brassBellQ.toFixed(2),
        noiseGain: +brassNoise.toFixed(5),
        phaseCoherence: 0,
        puffGateDepth: 0,
        harmonicWeights,
      };
    }

    // Autonomous compliant slap-valve + wet resonant formant squelch:
    // Enforce >= 1.28x cutoff separation and bound squelchSweepHz so modulated biquad frequency stays >= 110 Hz!
    const dynamicVowelHz = Math.max(360, Math.min(1280, spoutFormantHz * (0.55 + 0.58 * bNorm) + pitchHz * 1.1));
    const flapFormantHz = dynamicVowelHz * (1 - 0.35 * mute) + 1650 * (0.35 * mute);
    const flapCutoffHz = Math.max(
      Math.max(480, flapFormantHz * 1.28),
      Math.min(1850, flapFormantHz * (1.28 + 0.35 * bNorm + 0.22 * breach)),
    );
    const flapAmp = Math.min(0.42, rawBlowAmp * 1.65) * (1 - 0.15 * mute);
    const flapDrive = 1.25 + 0.75 * bNorm;
    const flapFormantDb = 11.5 + 3.0 * mute;
    const flapFormantQ = 4.8 + 2.2 * mute;
    const flapBellQ = 2.2 + 0.9 * mute;
    const flapNoise = rawBlowAmp * (0.004 + 0.018 * breach);

    const outFormantHz = (1 - flapBlend) * brassFormantHz + flapBlend * flapFormantHz;
    const outBellLpHz = (1 - flapBlend) * brassBellLpHz + flapBlend * flapCutoffHz;
    const rawSweepHz = (220 + 340 * bNorm) * flapBlend;
    const safeMaxSweepHz = Math.max(0, Math.min(outFormantHz, outBellLpHz) - 110);
    const outSquelchSweepHz = Math.min(rawSweepHz, safeMaxSweepHz);

    return {
      active: true,
      pitchHz: +pitchHz.toFixed(2),
      modeIndex: flapBlend > 0.5 ? 0 : modeIdx,
      amplitude: +((1 - flapBlend) * brassAmp + flapBlend * flapAmp).toFixed(4),
      drive: +((1 - flapBlend) * brassDrive + flapBlend * flapDrive).toFixed(4),
      formantHz: +outFormantHz.toFixed(1),
      formantGainDb: +((1 - flapBlend) * brassFormantDb + flapBlend * flapFormantDb).toFixed(2),
      formantQ: +((1 - flapBlend) * brassFormantQ + flapBlend * flapFormantQ).toFixed(2),
      bellLowpassHz: +outBellLpHz.toFixed(1),
      bellQ: +((1 - flapBlend) * brassBellQ + flapBlend * flapBellQ).toFixed(2),
      noiseGain: +((1 - flapBlend) * brassNoise + flapBlend * flapNoise).toFixed(5),
      phaseCoherence: +flapBlend.toFixed(3),
      puffGateDepth: +(rawBlowAmp * (0.022 + 0.035 * breach) * flapBlend).toFixed(4),
      flutterHz: +((1 - flapBlend) * 5.0 + flapBlend * (13.5 + 10.5 * bNorm)).toFixed(2),
      flutterFrac: +(0.11 * flapBlend * (0.55 + 0.65 * bNorm)).toFixed(4),
      squelchRateHz: +(9.5 + 14.0 * bNorm).toFixed(2),
      squelchSweepHz: +outSquelchSweepHz.toFixed(1),
      harmonicWeights,
    };
  }

  if (bore.exciter === 'flute_jet') {
    return {
      active: true,
      pitchHz: +pitchHz.toFixed(2),
      modeIndex: modeIdx,
      amplitude: +(amp * 0.92).toFixed(4),
      drive: +(0.38 + 0.22 * bNorm).toFixed(4),
      formantHz: +Math.max(360, Math.min(1200, pitchHz * 1.5)).toFixed(1),
      formantGainDb: 2.0,
      formantQ: 0.95,
      bellLowpassHz: +Math.max(520, Math.min(2800, pitchHz * (2.1 + 2.2 * bNorm))).toFixed(1),
      bellQ: 0.72,
      noiseGain: +(amp * (0.11 + 0.10 * breach)).toFixed(5),
      harmonicWeights,
    };
  }

  if (bore.exciter === 'free_reed') {
    const combFormantHz = Math.max(850, Math.min(2200, bore.toneholeCutoffHz ?? 1450));
    return {
      active: true,
      pitchHz: +pitchHz.toFixed(2),
      modeIndex: 0,
      amplitude: +(Math.min(0.36, rawBlowAmp * 1.12) * (1 - 0.15 * mute)).toFixed(4),
      drive: +(0.62 + 0.34 * bNorm).toFixed(4),
      formantHz: +combFormantHz.toFixed(1),
      formantGainDb: +(4.5 + 2.5 * mute).toFixed(2),
      formantQ: 1.65,
      bellLowpassHz: +Math.max(1400, Math.min(5200, pitchHz * (4.2 + 2.8 * bNorm))).toFixed(1),
      bellQ: 0.85,
      noiseGain: +(rawBlowAmp * (0.048 + 0.08 * breach)).toFixed(5),
      harmonicWeights,
    };
  }

  if (bore.exciter === 'double_reed') {
    const nasality = Math.max(0.3, Math.min(2.0, Number.isFinite(bore.doubleReedNasality) ? bore.doubleReedNasality! : 1.0));
    const nasalHz = Math.max(450, Math.min(1550, bore.toneholeCutoffHz ?? 1220));
    return {
      active: true,
      pitchHz: +pitchHz.toFixed(2),
      modeIndex: modeIdx,
      amplitude: +(amp * 1.02).toFixed(4),
      drive: +(0.66 + 0.38 * bNorm * qHealth).toFixed(4),
      formantHz: +(nasalHz * (1 + 0.25 * mute)).toFixed(1),
      formantGainDb: +(7.5 * nasality + 3.0 * mute).toFixed(2),
      formantQ: +(2.4 * Math.sqrt(nasality) + 1.4 * mute).toFixed(2),
      bellLowpassHz: +Math.max(950, Math.min(4200, Math.min(bellCut * (1.85 + 0.4 * breach), pitchHz * (3.6 + 3.4 * bNorm)))).toFixed(1),
      bellQ: +(1.15 + 0.8 * mute).toFixed(2),
      noiseGain: +(amp * (0.040 + 0.12 * breach)).toFixed(5),
      harmonicWeights,
    };
  }

  const baseFormant = Math.max(480, Math.min(1420, pitchHz * (bShape === 'cylindrical' ? 3.0 : 2.2)));
  return {
    active: true,
    pitchHz: +pitchHz.toFixed(2),
    modeIndex: modeIdx,
    amplitude: +(amp * 0.96).toFixed(4),
    drive: +(0.50 + 0.32 * bNorm * qHealth).toFixed(4),
    formantHz: +(baseFormant * (1 + 0.45 * mute)).toFixed(1),
    formantGainDb: +(3.6 + 3.5 * mute).toFixed(2),
    formantQ: +(1.3 + 1.6 * mute).toFixed(2),
    bellLowpassHz: +Math.max(620, Math.min(2500, Math.min(bellCut * (1.35 + 0.45 * breach), pitchHz * (2.5 + 2.9 * bNorm)))).toFixed(1),
    bellQ: +(0.88 + 0.8 * mute).toFixed(2),
    noiseGain: +(amp * (0.030 + 0.12 * breach)).toFixed(5),
    harmonicWeights,
  };
}

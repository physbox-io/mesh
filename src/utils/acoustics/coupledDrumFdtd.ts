// ---------------------------------------------------------------------------
// Two-Way Coupled 2D Tensioned Membrane + 3D Air Cavity FDTD for Drums & Timpani
// ---------------------------------------------------------------------------
//
// Physics implemented:
// 1. 2D Stiff Tensioned Membrane PDE (N_xy x N_xy Cartesian grid with circular
//    or rectangular Dirichlet boundary w = 0):
//      sigma * d^2w/dt^2 = T(t) * nabla^2 w - D * nabla^4 w
//                          - 2*sigma*gamma0 * dw/dt + 2*sigma*gamma1 * nabla^2(dw/dt)
//                          + kappa_c * p_cav(x, y, z=0, t) + f_ext(x, y, t)
//    with Kirchhoff–Carrier nonlinear tension modulation T(t) = T_0 * (1 + gamma_nl * <w^2>).
// 2. 3D Cylindrical / Parabolic Kettle Air Cavity FDTD (staggered leapfrog Yee grid
//    for acoustic pressure p^n and face velocities u_x, u_y, u_z^{n+1/2}):
//      rho_0 * du/dt = -nabla p
//      dp/dt = -K_0 * nabla . u   with top-face flux u_z(z=0) = -kappa_c * dw/dt
//    Exact discrete passivity: the work done by p_cav on the membrane cancels
//    identically with the volume-velocity work injected into layer k = 0!
//    - Enclosed parabolic kettle (timpani): adiabatic compression raises (0,1)
//      and internal lateral air sloshing lowers (1,1), shifting kettle pitch!
//    - Vented shell (snare/tom): passive lumped radiation-impedance vent port
//      coupled to the shell perimeter cell produces Helmholtz shell resonance.
// 3. Bottom-Head & Nonlinear Snare-Wire Bed Coupling (when snareBuzz > 0):
//    Bottom-cavity pressure p(x, y, z=H, t) drives a compliant resonant bottom
//    head oscillator; when bottom pressure/velocity exceeds the wire preload
//    threshold, rectified micro-chatter excites a 3-band steel snare-wire bank.
// 4. Off-center strike position (r/R, theta) with Gaussian mallet footprint,
//    Hertzian half-sine contact force pulse, and rimshot hoop transient.
// ---------------------------------------------------------------------------

import type {
  AcousticMembraneSpec,
  MembraneMaterialId,
  MembraneShapeKind,
  SceneNode,
} from '../../types/scene';
import {
  inferColliderContactProps,
  type BodyModalProfile,
} from '../modalAudio';
import {
  analyze3DCavityAndPorts,
  analyze3DSolidCrossSections,
  buildBodyRayScene,
  castSceneRay,
} from '../solidAcoustics3D';
import { isHandStrikerNode } from './malletContact';

const AIR_DENSITY_KGM3 = 1.204;
const SPEED_OF_SOUND_AIR = 343.0;
const AIR_BULK_MODULUS_PA = AIR_DENSITY_KGM3 * SPEED_OF_SOUND_AIR * SPEED_OF_SOUND_AIR;

export const COUPLED_DRUM_MAX_NXY = 15;
export const COUPLED_DRUM_MAX_NZ = 6;
export const COUPLED_DRUM_DEFAULT_NXY = 11;

interface MembraneMatSpec {
  densityKgM3: number;
  modulusGPa: number;
  poisson: number;
  intrinsicQ: number;
  brightness: number;
}

const MEMBRANE_MAT_TABLE: Record<MembraneMaterialId, MembraneMatSpec> = {
  mylar: { densityKgM3: 1390, modulusGPa: 4.5, poisson: 0.38, intrinsicQ: 92, brightness: 0.62 },
  coated_film: { densityKgM3: 1520, modulusGPa: 4.2, poisson: 0.38, intrinsicQ: 74, brightness: 0.48 },
  calfskin: { densityKgM3: 1180, modulusGPa: 2.4, poisson: 0.35, intrinsicQ: 64, brightness: 0.40 },
  kevlar: { densityKgM3: 1440, modulusGPa: 68.0, poisson: 0.36, intrinsicQ: 108, brightness: 0.78 },
};

export interface CoupledDrumBuildOptions {
  sceneNodes?: SceneNode[];
  localPoint?: [number, number, number];
  strikerNode?: SceneNode | null;
  strikerGeomName?: string;
  sampleRate?: number;
  /** Explicit override for normalized strike radius r/R in [0, 0.96]. */
  strikeRadiusNorm?: number;
  /** Explicit override for strike azimuth angle in radians. */
  strikeAngleRad?: number;
  /** Explicit override for two-way cavity coupling strength (0 = uncoupled, 1 = physical). */
  cavityCoupling?: number;
  /** Explicit override for snare wire buzz intensity in [0, 1]. */
  snareBuzz?: number;
  /** Explicit override for shell/kettle depth in meters. */
  cavityDepthM?: number;
  /** Optional override for grid lateral size (odd integer in [9, 15], default 13). */
  nxy?: number;
  /** Optional override for cavity axial layers (integer in [2, 6]). */
  nz?: number;
}

export interface CoupledDrumConfig {
  /** Schema tag for AudioWorklet message validation. */
  kind: 'coupled_drum_fdtd';
  sampleRate: number;
  substeps: number;
  nxy: number;
  nz: number;
  shape: MembraneShapeKind;
  radiusM: number;
  spanXM: number;
  spanYM: number;
  dx: number;
  dy: number;
  dz: number;
  /** 0 = cylindrical shell, > 0 = parabolic timpani kettle or conical hand-drum taper in [0, 0.7]. */
  kettleTaper: number;
  isClosedKettle: boolean;
  /** True for open-bottom single-head conical/cylindrical shells (e.g. bongos, congas) radiating from the open bottom face. */
  isOpenBottom?: boolean;
  hasBottomHead: boolean;
  /** Effective cavity volume represented by the FDTD grid (m^3). */
  cavityVolumeM3: number;

  // Membrane PDE parameters
  tensionNPerM: number;
  sigmaEff: number;
  stiffnessD: number;
  gamma0: number;
  gamma1: number;
  /** Nonlinear Kirchhoff–Carrier tension stretch gain (1 / m^2). */
  nlTensionGain: number;
  maxTensionBoost: number;

  // Two-way air cavity coupling
  cavityCoupling: number;
  airVelDamp: number;
  airPressDamp: number;

  // Vented shell port impedance (Helmholtz coupling)
  hasVent: boolean;
  ventCellIdx: number;
  ventAreaM2: number;
  ventInertance: number;
  ventResistance: number;

  // Bottom resonant head & snare-wire bed
  bottomHeadMassPerArea: number;
  bottomHeadStiffnessPerArea: number;
  bottomHeadGamma: number;
  snareBuzz: number;
  snarePressureThreshPa: number;
  snarePressureNormPa: number;
  snareVelThreshMps: number;
  snareVelNormMps: number;
  /** 3-band steel snare-wire resonator frequencies (Hz), derived from 3D snare-wire geoms when present. */
  snareBandHz?: [number, number, number];

  // Strike parameters
  strikeRadiusNorm: number;
  strikeAngleRad: number;
  malletRadiusM: number;
  impulseNs: number;
  tauC: number;
  rimshotGain: number;
  outputGain: number;
}

/**
 * Worklet message payload for `physbox-coupled-drum` (`public/coupledDrumProcessor.js`).
 */
export interface CoupledDrumWorkletStrikeMessage {
  type: 'STRIKE';
  config: CoupledDrumConfig;
  level: number;
}

export interface CoupledDrumWorkletDampMessage {
  type: 'DAMP';
  strength: number;
  holdSec: number;
}

export interface CoupledDrumWorkletSilenceMessage {
  type: 'SILENCE';
}

export interface CoupledDrumState {
  config: CoupledDrumConfig;
  nxy: number;
  nz: number;
  n2: number;
  n3: number;
  memMask: Uint8Array;
  cavMask: Uint8Array;
  activeMemCount: number;
  activeCavCount: number;
  radWeight: Float64Array;
  strikeWeight: Float64Array;
  bottomMask: Uint8Array;
  bottomCount: number;

  // Membrane fields
  w: Float64Array;
  vm: Float64Array;
  lapW: Float64Array;
  lapVm: Float64Array;

  // 3D air cavity staggered fields
  p: Float64Array;
  ux: Float64Array;
  uy: Float64Array;
  uz: Float64Array;

  // Vent port velocity
  uVent: number;

  // Bottom resonant head oscillator
  wBot: number;
  vBot: number;

  // Snare wire bed state (3-band metallic resonator + deterministic RNG)
  snareEnv: number;
  snarePrevPBot: number;
  rngState: number;
  snareBp1Y1: number;
  snareBp1Y2: number;
  snareBp2Y1: number;
  snareBp2Y2: number;
  snareBp3Y1: number;
  snareBp3Y2: number;

  // Hertzian strike pulse state (counted in substeps)
  pulseSubstep: number;
  pulseTotalSubsteps: number;
  pulsePeakForceN: number;

  // Rimshot hoop transient state
  rimStep: number;
  rimTotalSteps: number;
  rimGain: number;
  rimY1: number;
  rimY2: number;

  // DC blocker
  dcX1: number;
  dcY1: number;

  // Diagnostic telemetry updated every sample
  lastMembraneSample: number;
  lastVentSample: number;
  lastSnareSample: number;
  lastBottomPressurePa: number;
  lastPeakMemDispM: number;
}

function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return v < lo ? lo : v > hi ? hi : v;
}

function findNodeById(nodes: SceneNode[] | undefined, id: string): SceneNode | null {
  if (!nodes) return null;
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    if (n.id === id || n.name === id) return n;
    const sub = findNodeById(n.children, id);
    if (sub) return sub;
  }
  return null;
}

function findParentNode(nodes: SceneNode[] | undefined, childId: string): SceneNode | null {
  if (!nodes) return null;
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    if ((n.children ?? []).some((c) => c.id === childId)) return n;
    const sub = findParentNode(n.children, childId);
    if (sub) return sub;
  }
  return null;
}

function hasSiblingMembraneOnShell(
  headNode: SceneNode,
  shellNode: SceneNode,
  sceneNodes?: SceneNode[],
): boolean {
  if (!sceneNodes) return false;
  let found = false;
  const walk = (list: SceneNode[]) => {
    for (let i = 0; i < list.length; i++) {
      if (found) return;
      const n = list[i];
      if (n.id !== headNode.id && n.acousticMembrane) {
        if (
          n.acousticMembrane.shellNodeId === shellNode.id ||
          n.acousticMembrane.shellNodeId === shellNode.name
        ) {
          found = true;
          return;
        }
      }
      if (n.children?.length) walk(n.children);
    }
  };
  walk(sceneNodes);
  return found;
}

function shellHasClosedBottom(shellNode: SceneNode, normalAxis: 0 | 1 | 2): boolean {
  if (shellNode.isTube) return false;
  const rayScene = buildBodyRayScene(shellNode, false) ?? buildBodyRayScene(shellNode, true);
  if (!rayScene) return false;
  const b = rayScene.bounds;
  const org: [number, number, number] = [
    0.5 * (b[0] + b[1]),
    0.5 * (b[2] + b[3]),
    0.5 * (b[4] + b[5]),
  ];
  org[normalAxis] = b[2 * normalAxis] - 0.05;
  const dir: [number, number, number] = [0, 0, 0];
  dir[normalAxis] = 1;
  const ivs = castSceneRay(rayScene, org[0], org[1], org[2], dir[0], dir[1], dir[2]);
  return ivs.length >= 1;
}

/**
 * Measures the exact axial span and top/bottom inner bore radii of a hollow conical
 * or cylindrical drum shell by casting orthogonal transverse rays near its top (+axis)
 * and bottom (-axis) open ends.
 */
export function measureOpenShellConicalProfile(
  shellNode: SceneNode,
  normalAxis: 0 | 1 | 2,
  fallbackRadiusM: number,
): {
  axialLenM: number;
  topInnerRadiusM: number;
  bottomInnerRadiusM: number;
  taperRatio: number;
  frustumVolumeM3: number;
} {
  const rayScene = buildBodyRayScene(shellNode, false) ?? buildBodyRayScene(shellNode, true);
  if (!rayScene) {
    return {
      axialLenM: 0.14,
      topInnerRadiusM: fallbackRadiusM,
      bottomInnerRadiusM: fallbackRadiusM,
      taperRatio: 1.0,
      frustumVolumeM3: Math.PI * fallbackRadiusM * fallbackRadiusM * 0.14,
    };
  }
  const b = rayScene.bounds;
  const zMin = b[2 * normalAxis];
  const zMax = b[2 * normalAxis + 1];
  const axialLenM = Math.max(0.04, zMax - zMin);
  const uAxis = ((normalAxis + 1) % 3) as 0 | 1 | 2;
  const vAxis = ((normalAxis + 2) % 3) as 0 | 1 | 2;
  const center: [number, number, number] = [
    0.5 * (b[0] + b[1]),
    0.5 * (b[2] + b[3]),
    0.5 * (b[4] + b[5]),
  ];

  const probeInnerRadiusAt = (axCoord: number): number | null => {
    let sumR = 0;
    let cnt = 0;
    for (const transAxis of [uAxis, vAxis]) {
      const org: [number, number, number] = [center[0], center[1], center[2]];
      org[normalAxis] = axCoord;
      org[transAxis] = b[2 * transAxis] - 0.05;
      const dir: [number, number, number] = [0, 0, 0];
      dir[transAxis] = 1;
      const ivs = castSceneRay(rayScene, org[0], org[1], org[2], dir[0], dir[1], dir[2]);
      if (ivs.length >= 2) {
        // Inner bore is the air gap between the first and last solid wall segments
        const gap = ivs[ivs.length - 1][0] - ivs[0][1];
        if (gap > 0.01) {
          sumR += 0.5 * gap;
          cnt++;
        }
      }
    }
    return cnt > 0 ? sumR / cnt : null;
  };

  const rTopSample = probeInnerRadiusAt(zMax - 0.12 * axialLenM);
  const rBotSample = probeInnerRadiusAt(zMin + 0.12 * axialLenM);
  // Extrapolate linearly from [0.12, 0.88] probe stations to the exact top/bottom openings [0, 1]
  let topInnerRadiusM = rTopSample ?? fallbackRadiusM;
  let bottomInnerRadiusM = rBotSample ?? topInnerRadiusM;
  if (rTopSample !== null && rBotSample !== null) {
    const slope = (rTopSample - rBotSample) / 0.76;
    topInnerRadiusM = Math.max(0.015, rTopSample + 0.12 * slope);
    bottomInnerRadiusM = Math.max(0.015, rBotSample - 0.12 * slope);
  }
  const taperRatio = clamp(bottomInnerRadiusM / Math.max(1e-4, topInnerRadiusM), 0.42, 1.15);
  const frustumVolumeM3 =
    (Math.PI * axialLenM / 3) *
    (topInnerRadiusM * topInnerRadiusM + topInnerRadiusM * bottomInnerRadiusM + bottomInnerRadiusM * bottomInnerRadiusM);

  return {
    axialLenM,
    topInnerRadiusM,
    bottomInnerRadiusM,
    taperRatio,
    frustumVolumeM3,
  };
}

/**
 * Computes active membrane and 3D cavity cell masks and locates the vent cell index.
 */
export function buildCoupledDrumMasks(
  nxy: number,
  nz: number,
  shape: MembraneShapeKind,
  radiusM: number,
  dx: number,
  dy: number,
  kettleTaper: number,
): {
  memMask: Uint8Array;
  cavMask: Uint8Array;
  bottomMask: Uint8Array;
  activeMemCount: number;
  activeCavCount: number;
  bottomCount: number;
  perimeterCellIdx: number;
} {
  const n2 = nxy * nxy;
  const n3 = n2 * nz;
  const memMask = new Uint8Array(n2);
  const cavMask = new Uint8Array(n3);
  const bottomMask = new Uint8Array(n2);

  const c = 0.5 * (nxy - 1);
  const rEff = radiusM * 0.965;
  let activeMemCount = 0;

  for (let j = 1; j < nxy - 1; j++) {
    const y = (j - c) * dy;
    for (let i = 1; i < nxy - 1; i++) {
      const x = (i - c) * dx;
      const inside = shape === 'rectangular' ? true : Math.hypot(x, y) <= rEff;
      if (inside) {
        memMask[j * nxy + i] = 1;
        activeMemCount++;
      }
    }
  }

  let activeCavCount = 0;
  let bottomCount = 0;
  const midK = Math.floor(nz / 2);
  let perimeterCellIdx = midK * n2 + Math.floor(c) * nxy + Math.floor(c);
  let bestPerimR = -1;

  for (let k = 0; k < nz; k++) {
    const taperFrac = nz > 1 ? k / nz : 0;
    const layerScale = shape === 'circular' && kettleTaper > 0
      ? Math.sqrt(Math.max(0.20, 1 - kettleTaper * taperFrac))
      : 1.0;
    const layerR = rEff * layerScale;
    const kOff = k * n2;

    for (let j = 1; j < nxy - 1; j++) {
      const y = (j - c) * dy;
      for (let i = 1; i < nxy - 1; i++) {
        const x = (i - c) * dx;
        let inside: boolean;
        if (k === 0) {
          inside = memMask[j * nxy + i] === 1;
        } else if (shape === 'rectangular') {
          inside = true;
        } else {
          inside = Math.hypot(x, y) <= layerR;
        }
        if (inside) {
          const idx = kOff + j * nxy + i;
          cavMask[idx] = 1;
          activeCavCount++;
          if (k === nz - 1) {
            bottomMask[j * nxy + i] = 1;
            bottomCount++;
          }
          if (k === midK) {
            const r = Math.hypot(x, y);
            if (r > bestPerimR) {
              bestPerimR = r;
              perimeterCellIdx = idx;
            }
          }
        }
      }
    }
  }

  // Fallback: ensure at least the center cell is active on tiny/degenerate inputs
  if (activeMemCount === 0) {
    const ci = Math.floor(c);
    memMask[ci * nxy + ci] = 1;
    activeMemCount = 1;
    for (let k = 0; k < nz; k++) {
      cavMask[k * n2 + ci * nxy + ci] = 1;
    }
    bottomMask[ci * nxy + ci] = 1;
    activeCavCount = nz;
    bottomCount = 1;
    perimeterCellIdx = midK * n2 + ci * nxy + ci;
  }

  return {
    memMask,
    cavMask,
    bottomMask,
    activeMemCount,
    activeCavCount,
    bottomCount,
    perimeterCellIdx,
  };
}

/**
 * Deterministic builder for the two-way coupled 2D membrane + 3D air cavity FDTD.
 * Extracts physical geometry, tension, stiffness, shell/kettle volume, vent port
 * geometry, strike coordinates, and snare-wire bed parameters from `node` and `profile`.
 */
/**
 * Measures thin 3D drumhead thickness (mm) from the node's primary membrane geom when
 * `spec.thicknessMm` is not explicitly overridden (e.g. user-built thin cylinder/box heads).
 */
export function extractGeomMembraneThicknessMm(node: SceneNode): number | null {
  const geoms = node.geoms;
  if (!geoms || geoms.length === 0) return null;
  for (let i = 0; i < geoms.length; i++) {
    const g = geoms[i];
    if (g.role === 'visual' || g.role === 'acoustic' || g.csg === 'difference' || !g.size) continue;
    if (g.type === 'cylinder' && g.size.length >= 2) {
      const thickMm = Math.abs(g.size[1]) * 2 * 1000;
      if (thickMm >= 0.04 && thickMm <= 4.0) return thickMm;
    } else if (g.type === 'box' && g.size.length >= 3) {
      const minDimMm = Math.min(Math.abs(g.size[0]), Math.abs(g.size[1]), Math.abs(g.size[2])) * 2 * 1000;
      if (minDimMm >= 0.04 && minDimMm <= 4.0) return minDimMm;
    }
  }
  return null;
}

/**
 * Extracts physical snare-wire bed acoustics (3-band resonant frequencies & wire count buzz)
 * directly from 3D snare-wire capsules/cylinders on `node` or sibling heads sharing `shellNodeId`.
 */
export function extractSnareWireGeometry(
  node: SceneNode,
  sceneNodes?: SceneNode[],
): { snareBandHz: [number, number, number]; wireCount: number; autoBuzz: number } | null {
  const candidates: SceneNode[] = [node];
  const shellId = node.acousticMembrane?.shellNodeId;
  if (shellId && sceneNodes) {
    const visit = (list: SceneNode[]) => {
      for (const n of list) {
        if (n.id !== node.id && (n.id === shellId || n.acousticMembrane?.shellNodeId === shellId)) {
          candidates.push(n);
        }
        if (n.children?.length) visit(n.children);
      }
    };
    visit(sceneNodes);
  }

  let wireCount = 0;
  let sumLenM = 0;
  let sumRadM = 0;
  for (const cand of candidates) {
    const geoms = cand.geoms;
    if (!geoms) continue;
    for (let i = 0; i < geoms.length; i++) {
      const g = geoms[i];
      if (!g.name || !/snare_wire|snare_strand|wire_strand|snare_bed/i.test(g.name)) continue;
      let lenM = 0;
      let radM = 0.0009;
      if (g.fromto && g.fromto.length >= 6) {
        lenM = Math.hypot(
          g.fromto[3] - g.fromto[0],
          g.fromto[4] - g.fromto[1],
          g.fromto[5] - g.fromto[2],
        );
        if (g.size && g.size.length >= 1) radM = Math.max(0.0002, Math.abs(g.size[0]));
      } else if (g.size && g.size.length >= 2) {
        radM = Math.max(0.0002, Math.abs(g.size[0]));
        lenM = Math.abs(g.size[1]) * 2;
      }
      if (lenM >= 0.04) {
        wireCount++;
        sumLenM += lenM;
        sumRadM += radM;
      }
    }
  }
  if (wireCount === 0) return null;

  const meanLenM = Math.max(0.08, Math.min(0.80, sumLenM / wireCount));
  const meanRadM = Math.max(0.00025, Math.min(0.004, sumRadM / wireCount));
  const scale = (0.32 / meanLenM) * Math.sqrt(meanRadM / 0.0009);
  const f1 = Math.max(900, Math.min(4800, 1950 * scale));
  const f2 = Math.max(1700, Math.min(8200, 3650 * scale));
  const f3 = Math.max(3000, Math.min(12500, 6400 * scale));
  const autoBuzz = Math.max(0.35, Math.min(0.95, 0.35 + 0.09 * wireCount));
  return {
    snareBandHz: [+f1.toFixed(0), +f2.toFixed(0), +f3.toFixed(0)],
    wireCount,
    autoBuzz: +autoBuzz.toFixed(3),
  };
}

export function buildCoupledDrumConfig(
  node: SceneNode,
  profile: BodyModalProfile | null | undefined,
  impulseNs: number,
  opts?: CoupledDrumBuildOptions,
): CoupledDrumConfig | null {
  const spec: AcousticMembraneSpec | undefined = node.acousticMembrane;
  if (!spec) return null;

  const sampleRate = clamp(opts?.sampleRate ?? 48000, 16000, 192000);
  const dt = 1 / sampleRate;

  const mat = MEMBRANE_MAT_TABLE[spec.material] ?? MEMBRANE_MAT_TABLE.mylar;
  const geomThickMm = extractGeomMembraneThicknessMm(node);
  const thicknessMm = clamp(
    Number.isFinite(spec.thicknessMm) ? spec.thicknessMm : (geomThickMm ?? 0.25),
    0.04,
    4.0,
  );
  const h = thicknessMm * 1e-3;
  const tensionNPerM = clamp(spec.tensionNPerM || 1800, 15, 80000);

  // Planform geometry from 3D solid cross-section analysis
  const sec = analyze3DSolidCrossSections(node);
  const [, bMid, lMax] = sec.dimsSortedAsc;
  const [thickAxis, widthAxis, lenAxis] = sec.axisOrderAsc;
  const primary = (node.geoms ?? []).find(
    (g) => !g.csgDerived && g.csg !== 'difference' && g.role !== 'visual',
  );

  let shape: MembraneShapeKind = 'circular';
  if (spec.shape) {
    shape = spec.shape;
  } else if (
    primary?.type === 'box' ||
    (lMax / Math.max(1e-4, bMid) > 1.18 && primary?.type !== 'cylinder' && primary?.type !== 'ellipsoid')
  ) {
    shape = 'rectangular';
  }

  const spanXM = Math.max(0.04, bMid);
  const spanYM = Math.max(0.04, lMax);
  const radiusM = shape === 'circular'
    ? 0.25 * (spanXM + spanYM)
    : Math.sqrt((spanXM * spanYM) / Math.PI);
  const areaM2 = shape === 'circular' ? Math.PI * radiusM * radiusM : spanXM * spanYM;

  const centerLocal: [number, number, number] = [0, 0, 0];
  centerLocal[lenAxis] = 0.5 * (sec.lenBounds[0] + sec.lenBounds[1]);
  centerLocal[widthAxis] = 0.5 * (sec.widthBounds[0] + sec.widthBounds[1]);
  centerLocal[thickAxis] = primary?.pos?.[thickAxis] ?? 0;

  // Resolve coupled shell/kettle body
  const sceneNodes = opts?.sceneNodes;
  let shellNode: SceneNode | null = null;
  if (spec.shellNodeId && sceneNodes) {
    shellNode = findNodeById(sceneNodes, spec.shellNodeId);
    if (shellNode && shellNode.id === node.id) shellNode = null;
  }
  if (!shellNode && sceneNodes) {
    const parent = findParentNode(sceneNodes, node.id);
    if (parent) {
      const pCav = analyze3DCavityAndPorts(parent);
      if (pCav.hasHollowCavity || pCav.isOpenCupOrShell) shellNode = parent;
    }
  }

  const snareWireGeom = extractSnareWireGeometry(node, opts?.sceneNodes);
  const snareBuzz = clamp(opts?.snareBuzz ?? spec.snareBuzz ?? snareWireGeom?.autoBuzz ?? 0, 0, 1);
  const snareBandHz: [number, number, number] = snareWireGeom?.snareBandHz ?? [1950, 3650, 6400];
  let hasShellCavity = false;
  let isClosedKettle = false;
  let isOpenBottom = false;
  let hasBottomHead = snareBuzz > 0.05;
  let shellVolumeM3 = 0;
  let shellDepthM = opts?.cavityDepthM ?? 0.14;
  let shellTaperRatio = 1.0;
  let ventAreaM2 = 0;
  let ventEffLenM = 0.015;
  let hasVent = false;

  if (shellNode) {
    const shellCav = analyze3DCavityAndPorts(shellNode);
    const shellSec = analyze3DSolidCrossSections(shellNode);
    const [shThick, shW] = shellSec.dimsSortedAsc;
    if (opts?.cavityDepthM === undefined) {
      const rayScene = buildBodyRayScene(shellNode, false) ?? buildBodyRayScene(shellNode, true);
      const axialSpan = rayScene ? rayScene.bounds[2 * thickAxis + 1] - rayScene.bounds[2 * thickAxis] : 0;
      shellDepthM = Math.max(0.06, axialSpan > 0.03 ? axialSpan : shThick > 0.04 ? shThick : 0.45 * shW);
    }
    const closedBottom = shellHasClosedBottom(shellNode, thickAxis);
    const siblingHead = hasSiblingMembraneOnShell(node, shellNode, sceneNodes);
    if (siblingHead) hasBottomHead = true;

    if (shellCav.hasHollowCavity && shellCav.cavityVolumeM3 > 1e-5) {
      hasShellCavity = true;
      shellVolumeM3 = shellCav.cavityVolumeM3;
      const rimThresh = 0.30 * areaM2;
      let sideVentArea = 0;
      let sideVentCount = 0;
      let wideRimCount = 0;
      let minWidePortArea = Infinity;
      let maxWidePortArea = 0;
      for (let i = 0; i < shellCav.ports.length; i++) {
        const p = shellCav.ports[i];
        if (p.areaM2 >= rimThresh) {
          wideRimCount++;
          if (p.areaM2 < minWidePortArea) minWidePortArea = p.areaM2;
          if (p.areaM2 > maxWidePortArea) maxWidePortArea = p.areaM2;
        } else {
          sideVentCount++;
          sideVentArea += p.areaM2;
        }
      }
      if (spec.kettleCoupling !== undefined) {
        isClosedKettle = spec.kettleCoupling >= 0.45 && closedBottom && !hasBottomHead;
      } else {
        isClosedKettle = !hasBottomHead && closedBottom && wideRimCount <= 1 && sideVentCount === 0;
      }
      if (!isClosedKettle && sideVentCount > 0 && sideVentArea > 1e-6 && closedBottom) {
        hasVent = true;
        ventAreaM2 = sideVentArea;
        const rVent = Math.sqrt(sideVentArea / Math.PI);
        ventEffLenM = 0.008 + 1.7 * rVent;
      } else if (!isClosedKettle && !closedBottom && !hasBottomHead) {
        // Open-bottom single-head conical/cylindrical shell (bongo / conga / open tom)
        isOpenBottom = true;
        hasVent = true;
        const cone = measureOpenShellConicalProfile(shellNode, thickAxis, radiusM);
        shellTaperRatio = cone.taperRatio;
        if (cone.frustumVolumeM3 > shellVolumeM3) {
          shellVolumeM3 = cone.frustumVolumeM3;
        }
        const rBot = Math.max(0.02, cone.bottomInnerRadiusM);
        ventAreaM2 = Math.PI * rBot * rBot;
        ventEffLenM = Math.max(0.015, 0.6133 * rBot);
      } else if (!isClosedKettle && sideVentCount > 0 && sideVentArea > 1e-6) {
        hasVent = true;
        ventAreaM2 = sideVentArea;
        const rVent = Math.sqrt(sideVentArea / Math.PI);
        ventEffLenM = 0.008 + 1.7 * rVent;
      }
    } else if (shellCav.isOpenCupOrShell || shellNode.isTube || shellSec.hollowFraction >= 0.18) {
      hasShellCavity = true;
      shellVolumeM3 = Math.max(1e-4, areaM2 * shellDepthM);
      if (spec.kettleCoupling !== undefined) {
        isClosedKettle = spec.kettleCoupling >= 0.45 && closedBottom && !hasBottomHead;
      } else {
        isClosedKettle = !hasBottomHead && closedBottom && !shellNode.isTube;
      }
      if (!isClosedKettle && !hasBottomHead && (shellNode.isTube || !closedBottom)) {
        isOpenBottom = true;
        hasVent = true;
        ventAreaM2 = Math.PI * radiusM * radiusM;
        ventEffLenM = Math.max(0.015, 0.6133 * radiusM);
      }
    }
  } else if ((spec.kettleCoupling ?? 0) >= 0.45 && !hasBottomHead) {
    hasShellCavity = true;
    isClosedKettle = true;
    if (opts?.cavityDepthM === undefined) {
      shellDepthM = Math.max(0.14, 1.05 * radiusM);
    }
    shellVolumeM3 = (2 / 3) * Math.PI * radiusM * radiusM * shellDepthM;
  } else if (hasBottomHead) {
    // Dual-head snare without explicit shellNode passed: synthesize standard 5.5" shell volume
    hasShellCavity = true;
    if (opts?.cavityDepthM === undefined) {
      shellDepthM = 0.13;
    }
    shellVolumeM3 = areaM2 * shellDepthM;
    hasVent = true;
    ventAreaM2 = Math.PI * 0.006 * 0.006; // 12 mm snare air vent
    ventEffLenM = 0.008 + 1.7 * 0.006;
  }

  // If caller explicitly passed cavityDepthM, scale shellVolumeM3 proportionally
  if (opts?.cavityDepthM !== undefined && opts.cavityDepthM > 0.02) {
    shellDepthM = clamp(opts.cavityDepthM, 0.04, 0.90);
    const geomFactor = isClosedKettle ? 0.68 : 1.0;
    shellVolumeM3 = areaM2 * shellDepthM * geomFactor;
  } else if (shellVolumeM3 <= 1e-5) {
    shellVolumeM3 = areaM2 * shellDepthM;
  }

  // Two-way cavity coupling strength
  const defaultCoupling = hasShellCavity
    ? isClosedKettle
      ? clamp(spec.kettleCoupling ?? 1.0, 0, 1.5)
      : hasBottomHead
        ? 1.0
        : clamp(spec.kettleCoupling ?? 0.85, 0, 1.5)
    : 0.0;
  const cavityCoupling = clamp(opts?.cavityCoupling ?? defaultCoupling, 0, 1.5);

  // Grid resolution
  let nxy = Math.round(clamp(opts?.nxy ?? COUPLED_DRUM_DEFAULT_NXY, 9, COUPLED_DRUM_MAX_NXY));
  if ((nxy & 1) === 0) nxy = Math.min(COUPLED_DRUM_MAX_NXY, nxy + 1);
  const nz = Math.round(clamp(opts?.nz ?? (isClosedKettle ? 3 : 2), 2, COUPLED_DRUM_MAX_NZ));

  const dx = (shape === 'circular' ? 2 * radiusM : spanXM) / (nxy - 1);
  const dy = (shape === 'circular' ? 2 * radiusM : spanYM) / (nxy - 1);
  const kettleTaper = shape === 'circular'
    ? (isClosedKettle ? 0.56 : isOpenBottom ? clamp(1 - shellTaperRatio * shellTaperRatio, 0, 0.52) : 0.0)
    : 0.0;

  const masks = buildCoupledDrumMasks(nxy, nz, shape, radiusM, dx, dy, kettleTaper);

  // Choose dz so the discrete 3D FDTD cavity volume matches the physical shell/kettle volume!
  const targetDz = shellVolumeM3 / Math.max(1e-6, masks.activeCavCount * dx * dy);
  const dz = clamp(targetDz, 0.018, 0.40);
  const cavityVolumeM3 = masks.activeCavCount * dx * dy * dz;

  // Membrane material constants
  const E = mat.modulusGPa * 1e9;
  const nu = mat.poisson;
  let stiffnessD = (E * h * h * h) / (12 * (1 - nu * nu));
  const sigmaFilm = mat.densityKgM3 * h;
  // Front-side baffled external air-radiation inertia (internal cavity inertia is simulated by 3D FDTD!)
  const sigmaFrontAir = 0.24 * AIR_DENSITY_KGM3 * radiusM;
  const sigmaEff = Math.max(0.03, sigmaFilm + sigmaFrontAir);

  // Damping parameters (gamma0 = broadband/radiation loss, gamma1 = viscoelastic HF loss)
  const refFreqHz = profile?.fundamentalHz && profile.fundamentalHz > 20
    ? profile.fundamentalHz
    : (2.4048 / (2 * Math.PI * radiusM)) * Math.sqrt(tensionNPerM / sigmaEff);
  const effectiveQ = isClosedKettle && snareBuzz <= 0.05
    ? mat.intrinsicQ * 1.15
    : snareBuzz > 0.05
      ? mat.intrinsicQ * 0.42
      : mat.intrinsicQ * 0.65;
  const gamma0 = clamp((Math.PI * refFreqHz) / Math.max(14, effectiveQ), 1.8, 38);

  // Hard-strike nonlinear Kirchhoff–Carrier tension stretch
  const nlScale = clamp(spec.nonlinearGlide ?? 1.0, 0, 2.5);
  const nlTensionGain = nlScale * (0.45 * E * h) / Math.max(1e-3, tensionNPerM * radiusM * radiusM);
  const maxTensionBoost = 1.60;

  // Compute exact CFL-safe substep count (1..4) for unconditional numerical stability!
  const lapMax = 4 / (dx * dx) + 4 / (dy * dy);
  const tMax = tensionNPerM * maxTensionBoost;
  const w2Cav =
    SPEED_OF_SOUND_AIR * SPEED_OF_SOUND_AIR * (lapMax + 4 / (dz * dz));
  const w2Cpl =
    (AIR_BULK_MODULUS_PA * cavityCoupling * cavityCoupling) / (sigmaEff * dz);
  const w2Mem = (tMax / sigmaEff) * lapMax + (stiffnessD / sigmaEff) * lapMax * lapMax;

  let substeps = Math.max(
    1,
    Math.ceil(Math.sqrt(((w2Mem + w2Cav + w2Cpl) * dt * dt) / 2.8)),
  );
  if (substeps > 4) {
    substeps = 4;
    // Cap biharmonic stiffness if extreme synthetic parameters still push CFL
    const dtSub = dt / substeps;
    const maxW2Mem = Math.max(1e3, 3.2 / (dtSub * dtSub) - w2Cav - w2Cpl);
    const tensionPart = (tMax / sigmaEff) * lapMax;
    if (tensionPart + (stiffnessD / sigmaEff) * lapMax * lapMax > maxW2Mem) {
      stiffnessD = Math.max(0, ((maxW2Mem - tensionPart) * sigmaEff) / (lapMax * lapMax));
    }
  }
  const dtSub = dt / substeps;

  // Frequency-dependent viscoelastic damping gamma1 strictly bounded for explicit stability
  const desiredGamma1 = clamp(0.0014 * (1.2 - 0.5 * mat.brightness), 0.0002, 0.004);
  const maxSafeGamma1 = 0.032 / (lapMax * dtSub);
  const gamma1 = Math.min(desiredGamma1, maxSafeGamma1);

  // Air cavity viscous/thermal boundary damping per substep
  const airVelDamp = Math.exp(-26 * dtSub);
  const airPressDamp = Math.exp(-14 * dtSub);

  // Vent port acoustic inertance and radiation resistance
  const ventInertance = AIR_DENSITY_KGM3 * Math.max(0.005, ventEffLenM);
  const ventResistance = AIR_DENSITY_KGM3 * SPEED_OF_SOUND_AIR * (hasBottomHead ? 0.14 : isOpenBottom ? 0.28 : 0.22);

  // Bottom resonant head oscillator (for dual-head snare / tom)
  const bottomHeadMassPerArea = 0.14 + 0.12 * AIR_DENSITY_KGM3 * radiusM;
  const fBotHz = clamp(refFreqHz * 1.18, 90, 420);
  const omegaBot = 2 * Math.PI * fBotHz;
  const bottomHeadStiffnessPerArea = bottomHeadMassPerArea * omegaBot * omegaBot;
  const bottomHeadGamma = clamp(omegaBot / (snareBuzz > 0.05 ? 16 : 28), 10, 85);

  // Strike coordinates (r/R, theta)
  let strikeRadiusNorm = snareBuzz > 0.05 ? 0.18 : 0.58;
  let strikeAngleRad = 0.35;
  if (opts?.localPoint) {
    const du = opts.localPoint[widthAxis] - centerLocal[widthAxis];
    const dv = opts.localPoint[lenAxis] - centerLocal[lenAxis];
    strikeRadiusNorm = clamp(Math.hypot(du, dv) / Math.max(1e-4, radiusM), 0, 0.94);
    strikeAngleRad = Math.atan2(dv, du);
  }
  if (opts?.strikeRadiusNorm !== undefined) {
    strikeRadiusNorm = clamp(opts.strikeRadiusNorm, 0, 0.94);
  }
  if (opts?.strikeAngleRad !== undefined) {
    strikeAngleRad = Number.isFinite(opts.strikeAngleRad) ? opts.strikeAngleRad : 0.35;
  }

  // Mallet contact duration tauC and footprint width
  const strikerProps = opts?.strikerNode !== undefined
    ? inferColliderContactProps(opts.strikerNode, opts.strikerGeomName)
    : null;
  const safeImpulse = clamp(impulseNs, 0.002, 12.0);
  const headEffectiveMassKg = Math.max(0.005, 0.43 * sigmaEff * areaM2);
  const mBeater = strikerProps ? Math.min(0.18, strikerProps.massKg) : 0.032;
  const kHead = Math.max(120, 4 * Math.PI * tensionNPerM);
  const tauBase = Math.PI * Math.sqrt(mBeater / (kHead * (1 + mBeater / headEffectiveMassKg)));
  const beaterSoftFactor = strikerProps
    ? clamp(Math.pow(2e9 / Math.max(1e7, strikerProps.modulusPa), 0.12), 0.65, 1.65)
    : 1.0;
  const isHandStriker = isHandStrikerNode(opts?.strikerNode, opts?.strikerGeomName);
  const isCenterMuffle = isHandStriker && strikeRadiusNorm < 0.28;
  const isRimSlap = strikeRadiusNorm >= 0.68 && (isHandStriker ? safeImpulse >= 0.12 : safeImpulse >= 0.25);

  const handTauScale = isRimSlap ? 0.65 : isCenterMuffle ? 1.28 : isHandStriker ? 1.05 : 1.0;
  const tauC = profile?.contactDurationSec && profile.contactDurationSec > 1e-4
    ? clamp(profile.contactDurationSec * (isRimSlap ? 0.72 : 1.0), 0.00045, 0.0065)
    : clamp(tauBase * beaterSoftFactor * 0.55 * handTauScale, 0.00045, 0.0065);

  const handFootprintScale = isCenterMuffle ? 1.32 : isRimSlap ? 0.82 : isHandStriker ? 1.12 : 1.0;
  const malletRadiusM = clamp(
    radiusM * (0.11 + 0.05 * (beaterSoftFactor - 0.65)) * handFootprintScale,
    dx * 0.65,
    radiusM * 0.34,
  );

  // Hand-drum center palm muffling increases damping; rim-edge slap boosts nonlinear tension stretch
  const finalGamma0 = clamp(isCenterMuffle ? gamma0 * 1.75 : gamma0, 1.8, 55);
  const finalNlTensionGain = isRimSlap ? nlTensionGain * 1.55 : isCenterMuffle ? nlTensionGain * 0.65 : nlTensionGain;

  // Rimshot / hand-slap transient activates smoothly near the rim (r/R >= 0.68..0.72), scaled by VST rimshotSensitivity
  const rimSens = clamp(spec.rimshotSensitivity ?? 1.0, 0, 2.0);
  const baseRimshotGain = strikeRadiusNorm > 0.72
    ? clamp(((strikeRadiusNorm - 0.72) / 0.22) * (0.35 + 0.65 * mat.brightness) * rimSens, 0, 1.5)
    : 0;
  const rimshotGain = isRimSlap
    ? Math.max(baseRimshotGain, clamp(0.45 * rimSens, 0, 1.5))
    : baseRimshotGain;

  // Snare wire contact thresholds (calibrated to physical bottom-cavity Pa, adjustable via snareStrainerTension)
  const strainerTension = clamp(spec.snareStrainerTension ?? 0.5, 0, 1);
  const strainerScale = 0.35 + 2.3 * strainerTension; // 0 = 0.35x loose ghost-note buzz, 0.5 = 1.5x default, 1 = 2.65x tight
  const snarePressureThreshPa = 1.2 * strainerScale * (1.25 - 0.5 * snareBuzz);
  const snarePressureNormPa = 48.0;
  const snareVelThreshMps = 0.003;
  const snareVelNormMps = 0.18;

  // Output calibration gain (scales physical m/s membrane velocity radiation into clean unclipped [-0.85, 0.85] PCM)
  const outputGain = clamp(0.18 / Math.max(0.18, Math.sqrt(areaM2 * 14)), 0.08, 0.45);

  return {
    kind: 'coupled_drum_fdtd',
    sampleRate,
    substeps,
    nxy,
    nz,
    shape,
    radiusM,
    spanXM,
    spanYM,
    dx,
    dy,
    dz,
    kettleTaper,
    isClosedKettle,
    isOpenBottom,
    hasBottomHead,
    cavityVolumeM3,
    tensionNPerM,
    sigmaEff,
    stiffnessD,
    gamma0: finalGamma0,
    gamma1,
    nlTensionGain: finalNlTensionGain,
    maxTensionBoost,
    cavityCoupling,
    airVelDamp,
    airPressDamp,
    hasVent,
    ventCellIdx: masks.perimeterCellIdx,
    ventAreaM2,
    ventInertance,
    ventResistance,
    bottomHeadMassPerArea,
    bottomHeadStiffnessPerArea,
    bottomHeadGamma,
    snareBuzz,
    snarePressureThreshPa,
    snarePressureNormPa,
    snareVelThreshMps,
    snareVelNormMps,
    snareBandHz,
    strikeRadiusNorm,
    strikeAngleRad,
    malletRadiusM,
    impulseNs: safeImpulse,
    tauC,
    rimshotGain,
    outputGain,
  };
}

/**
 * Computes normalized Gaussian strike distribution weights over active membrane cells.
 */
export function fillStrikeWeights(
  outWeights: Float64Array,
  memMask: Uint8Array,
  nxy: number,
  dx: number,
  dy: number,
  radiusM: number,
  strikeRadiusNorm: number,
  strikeAngleRad: number,
  malletRadiusM: number,
): void {
  const c = 0.5 * (nxy - 1);
  const rStrike = clamp(strikeRadiusNorm, 0, 0.94) * radiusM * 0.92;
  const xs = rStrike * Math.cos(strikeAngleRad);
  const ys = rStrike * Math.sin(strikeAngleRad);
  const invTwoW2 = 1 / Math.max(1e-6, 2 * malletRadiusM * malletRadiusM);

  let sum = 0;
  for (let j = 0; j < nxy; j++) {
    const y = (j - c) * dy;
    const rowOff = j * nxy;
    for (let i = 0; i < nxy; i++) {
      const idx = rowOff + i;
      if (memMask[idx] === 0) {
        outWeights[idx] = 0;
        continue;
      }
      const x = (i - c) * dx;
      const d2 = (x - xs) * (x - xs) + (y - ys) * (y - ys);
      const w = Math.exp(-d2 * invTwoW2);
      outWeights[idx] = w;
      sum += w;
    }
  }
  if (sum > 1e-12) {
    const inv = 1 / sum;
    for (let idx = 0; idx < nxy * nxy; idx++) {
      outWeights[idx] *= inv;
    }
  }
}

/**
 * Allocates a fresh coupled-drum FDTD simulation state ready for stepping.
 */
export function createCoupledDrumState(config: CoupledDrumConfig): CoupledDrumState {
  const { nxy, nz, shape, radiusM, dx, dy, kettleTaper } = config;
  const n2 = nxy * nxy;
  const n3 = n2 * nz;

  const masks = buildCoupledDrumMasks(nxy, nz, shape, radiusM, dx, dy, kettleTaper);

  // Off-axis overhead microphone Rayleigh Green's function pickup: w_rad(i,j) ~ 1 / |r_ij - r_mic|
  // Captures monopole (0,n), dipole (1,n), quadrupole (2,n), and higher azimuthal (m,n) modes physically!
  const radWeight = new Float64Array(n2);
  const c = 0.5 * (nxy - 1);
  const micX = 0.78 * radiusM;
  const micY = 0.36 * radiusM;
  const micZ = 0.55 * radiusM;
  let radSum = 0;
  for (let j = 0; j < nxy; j++) {
    const y = (j - c) * dy;
    for (let i = 0; i < nxy; i++) {
      const idx = j * nxy + i;
      if (masks.memMask[idx] === 0) continue;
      const x = (i - c) * dx;
      const d = Math.hypot(x - micX, y - micY, micZ);
      const wMic = 1 / Math.max(0.04, d);
      radWeight[idx] = wMic;
      radSum += wMic;
    }
  }
  if (radSum > 1e-12) {
    const invRadSum = 1 / radSum;
    for (let idx = 0; idx < n2; idx++) {
      radWeight[idx] *= invRadSum;
    }
  }

  const strikeWeight = new Float64Array(n2);
  fillStrikeWeights(
    strikeWeight,
    masks.memMask,
    nxy,
    dx,
    dy,
    radiusM,
    config.strikeRadiusNorm,
    config.strikeAngleRad,
    config.malletRadiusM,
  );

  return {
    config,
    nxy,
    nz,
    n2,
    n3,
    memMask: masks.memMask,
    cavMask: masks.cavMask,
    activeMemCount: masks.activeMemCount,
    activeCavCount: masks.activeCavCount,
    radWeight,
    strikeWeight,
    bottomMask: masks.bottomMask,
    bottomCount: masks.bottomCount,
    w: new Float64Array(n2),
    vm: new Float64Array(n2),
    lapW: new Float64Array(n2),
    lapVm: new Float64Array(n2),
    p: new Float64Array(n3),
    ux: new Float64Array(n3),
    uy: new Float64Array(n3),
    uz: new Float64Array(n3),
    uVent: 0,
    wBot: 0,
    vBot: 0,
    snareEnv: 0,
    snarePrevPBot: 0,
    rngState: 0x243f6a88,
    snareBp1Y1: 0,
    snareBp1Y2: 0,
    snareBp2Y1: 0,
    snareBp2Y2: 0,
    snareBp3Y1: 0,
    snareBp3Y2: 0,
    pulseSubstep: 0,
    pulseTotalSubsteps: 0,
    pulsePeakForceN: 0,
    rimStep: 0,
    rimTotalSteps: 0,
    rimGain: 0,
    rimY1: 0,
    rimY2: 0,
    dcX1: 0,
    dcY1: 0,
    lastMembraneSample: 0,
    lastVentSample: 0,
    lastSnareSample: 0,
    lastBottomPressurePa: 0,
    lastPeakMemDispM: 0,
  };
}

/**
 * Triggers a Hertzian mallet strike on `state` (optionally overriding strike position or impulse).
 */
export function triggerCoupledDrumStrike(
  state: CoupledDrumState,
  overrides?: {
    impulseNs?: number;
    tauC?: number;
    strikeRadiusNorm?: number;
    strikeAngleRad?: number;
    rimshotGain?: number;
  },
): void {
  const cfg = state.config;
  const rNorm = overrides?.strikeRadiusNorm ?? cfg.strikeRadiusNorm;
  const theta = overrides?.strikeAngleRad ?? cfg.strikeAngleRad;
  const impulseNs = clamp(overrides?.impulseNs ?? cfg.impulseNs, 0.002, 12.0);
  const tauC = clamp(overrides?.tauC ?? cfg.tauC, 0.00045, 0.0065);
  const rimGain = overrides?.rimshotGain ?? cfg.rimshotGain;

  fillStrikeWeights(
    state.strikeWeight,
    state.memMask,
    state.nxy,
    cfg.dx,
    cfg.dy,
    cfg.radiusM,
    rNorm,
    theta,
    cfg.malletRadiusM,
  );

  const dtSub = 1 / (cfg.sampleRate * cfg.substeps);
  const totalSubsteps = Math.max(4, Math.round(tauC / dtSub));
  // Integral of sin^1.5(pi * u) from 0 to 1 is ~0.5563 -> F_peak = J / (0.5563 * tauC)
  state.pulsePeakForceN = impulseNs / (0.5563 * tauC);
  state.pulseTotalSubsteps = totalSubsteps;
  state.pulseSubstep = 0;

  if (rimGain > 0.01) {
    state.rimStep = 0;
    state.rimTotalSteps = Math.max(24, Math.round(0.018 * cfg.sampleRate));
    state.rimGain = rimGain * Math.min(1.5, Math.pow(impulseNs / 0.35, 0.65));
  } else {
    state.rimStep = 0;
    state.rimTotalSteps = 0;
    state.rimGain = 0;
  }
}

/**
 * Advances the two-way coupled 2D membrane + 3D air cavity FDTD by one audio sample
 * (internally executing `config.substeps` symplectic leapfrog sub-steps) and returns
 * the radiated audio sample.
 */
export function stepCoupledDrumFdtd(state: CoupledDrumState, dampBoost = 1.0): number {
  const cfg = state.config;
  const {
    nxy,
    nz,
    n2,
    memMask,
    cavMask,
    bottomMask,
    w,
    vm,
    lapW,
    lapVm,
    p,
    ux,
    uy,
    uz,
  } = state;

  const dtSub = 1 / (cfg.sampleRate * cfg.substeps);
  const invDx = 1 / cfg.dx;
  const invDy = 1 / cfg.dy;
  const invDz = 1 / cfg.dz;
  const invDx2 = invDx * invDx;
  const invDy2 = invDy * invDy;
  const cellArea = cfg.dx * cfg.dy;
  const cellVol = cellArea * cfg.dz;

  const velCoeffX = dtSub / (AIR_DENSITY_KGM3 * cfg.dx);
  const velCoeffY = dtSub / (AIR_DENSITY_KGM3 * cfg.dy);
  const velCoeffZ = dtSub / (AIR_DENSITY_KGM3 * cfg.dz);
  const pressCoeff = AIR_BULK_MODULUS_PA * dtSub;

  const effGamma0 = cfg.gamma0 * Math.max(1.0, dampBoost);
  const dampNum = 1 - effGamma0 * dtSub;
  const dampDenInv = 1 / (1 + effGamma0 * dtSub);
  const invSigma = dtSub / cfg.sigmaEff;
  const kappaC = cfg.cavityCoupling;
  const hasCavity = kappaC > 1e-6;

  // Vent port coefficients
  const ventAlpha = 0.5 * cfg.ventResistance * dtSub / Math.max(1e-6, cfg.ventInertance);
  const ventNum = 1 - ventAlpha;
  const ventDenInv = 1 / (1 + ventAlpha);
  const ventPDrive = dtSub / Math.max(1e-6, cfg.ventInertance);

  // Bottom head oscillator coefficients
  const botDampNum = 1 - cfg.bottomHeadGamma * dtSub;
  const botDampDenInv = 1 / (1 + cfg.bottomHeadGamma * dtSub);
  const botInvMass = dtSub / Math.max(1e-4, cfg.bottomHeadMassPerArea);

  let bottomPressureMeanPa = 0;

  for (let sub = 0; sub < cfg.substeps; sub++) {
    // 1. Evaluate current Hertzian strike force pulse
    let forceTotalN = 0;
    if (state.pulseSubstep < state.pulseTotalSubsteps) {
      const u = (state.pulseSubstep + 0.5) / state.pulseTotalSubsteps;
      const s = Math.sin(Math.PI * u);
      forceTotalN = state.pulsePeakForceN * s * Math.sqrt(Math.max(0, s));
      state.pulseSubstep++;
    }

    // 2. Compute 2D Laplacians of w and vm + mean-square displacement for nonlinear tension
    let sumW2 = 0;
    let peakW = 0;
    for (let j = 1; j < nxy - 1; j++) {
      const row = j * nxy;
      for (let i = 1; i < nxy - 1; i++) {
        const idx = row + i;
        if (memMask[idx] === 0) {
          lapW[idx] = 0;
          lapVm[idx] = 0;
          continue;
        }
        const wc = w[idx];
        const absW = wc < 0 ? -wc : wc;
        if (absW > peakW) peakW = absW;
        sumW2 += wc * wc;

        lapW[idx] =
          (w[idx - 1] + w[idx + 1] - 2 * wc) * invDx2 +
          (w[idx - nxy] + w[idx + nxy] - 2 * wc) * invDy2;
        const vc = vm[idx];
        lapVm[idx] =
          (vm[idx - 1] + vm[idx + 1] - 2 * vc) * invDx2 +
          (vm[idx - nxy] + vm[idx + nxy] - 2 * vc) * invDy2;
      }
    }
    state.lastPeakMemDispM = peakW;

    const meanW2 = sumW2 / Math.max(1, state.activeMemCount);
    const tensionBoost = Math.min(cfg.maxTensionBoost, 1 + cfg.nlTensionGain * meanW2);
    const tEff = cfg.tensionNPerM * tensionBoost;

    // 3. Half-step update of 3D air cavity staggered velocities (ux, uy, uz) & vent port
    if (hasCavity) {
      const da = cfg.airVelDamp;
      for (let k = 0; k < nz; k++) {
        const kOff = k * n2;
        const hasNextK = k < nz - 1;
        for (let j = 1; j < nxy - 1; j++) {
          const row = kOff + j * nxy;
          for (let i = 1; i < nxy - 1; i++) {
            const idx = row + i;
            if (cavMask[idx] === 0) continue;
            const pc = p[idx];

            // +x interior face
            if (cavMask[idx + 1] === 1) {
              ux[idx] = da * ux[idx] - velCoeffX * (p[idx + 1] - pc);
            } else {
              ux[idx] = 0;
            }
            // +y interior face
            if (cavMask[idx + nxy] === 1) {
              uy[idx] = da * uy[idx] - velCoeffY * (p[idx + nxy] - pc);
            } else {
              uy[idx] = 0;
            }
            // +z interior face
            if (hasNextK && cavMask[idx + n2] === 1) {
              uz[idx] = da * uz[idx] - velCoeffZ * (p[idx + n2] - pc);
            } else {
              uz[idx] = 0;
            }
          }
        }
      }

      if (cfg.hasVent) {
        let pVent: number;
        if (cfg.isOpenBottom) {
          let sumPB = 0;
          const botOff = (nz - 1) * n2;
          for (let idx2 = 0; idx2 < n2; idx2++) {
            if (bottomMask[idx2] === 1) sumPB += p[botOff + idx2];
          }
          pVent = sumPB / Math.max(1, state.bottomCount);
        } else {
          pVent = p[cfg.ventCellIdx];
        }
        state.uVent = (ventNum * state.uVent + ventPDrive * pVent) * ventDenInv;
      }
    }

    // 4. Half-step update of 2D membrane velocity vm (with biharmonic -D*nabla^4 w and +kappaC*p(k=0))
    const twoSigmaGamma1 = 2 * cfg.sigmaEff * cfg.gamma1;
    for (let j = 1; j < nxy - 1; j++) {
      const row = j * nxy;
      for (let i = 1; i < nxy - 1; i++) {
        const idx = row + i;
        if (memMask[idx] === 0) continue;

        let biharm = 0;
        if (cfg.stiffnessD > 0) {
          const lc = lapW[idx];
          biharm =
            (lapW[idx - 1] + lapW[idx + 1] - 2 * lc) * invDx2 +
            (lapW[idx - nxy] + lapW[idx + nxy] - 2 * lc) * invDy2;
        }

        const pBack = hasCavity ? kappaC * p[idx] : 0;
        const fExtPerArea = forceTotalN > 0 ? (forceTotalN * state.strikeWeight[idx]) / cellArea : 0;
        const rhs = tEff * lapW[idx] - cfg.stiffnessD * biharm + twoSigmaGamma1 * lapVm[idx] + pBack + fExtPerArea;

        vm[idx] = (dampNum * vm[idx] + invSigma * rhs) * dampDenInv;
      }
    }

    // 5. Update bottom resonant head oscillator driven by bottom cavity layer pressure
    if (hasCavity && cfg.hasBottomHead) {
      let sumPBot = 0;
      const botOff = (nz - 1) * n2;
      for (let idx2 = 0; idx2 < n2; idx2++) {
        if (bottomMask[idx2] === 1) {
          sumPBot += p[botOff + idx2];
        }
      }
      bottomPressureMeanPa = sumPBot / Math.max(1, state.bottomCount);
      const botRhs = kappaC * bottomPressureMeanPa - cfg.bottomHeadStiffnessPerArea * state.wBot;
      state.vBot = (botDampNum * state.vBot + botInvMass * botRhs) * botDampDenInv;
      state.wBot += dtSub * state.vBot;
    } else if (hasCavity) {
      // Still measure bottom cavity pressure for diagnostics
      let sumPBot = 0;
      const botOff = (nz - 1) * n2;
      for (let idx2 = 0; idx2 < n2; idx2++) {
        if (bottomMask[idx2] === 1) {
          sumPBot += p[botOff + idx2];
        }
      }
      bottomPressureMeanPa = sumPBot / Math.max(1, state.bottomCount);
    }

    // 6. Integer-step update of 2D membrane displacement w
    for (let idx = 0; idx < n2; idx++) {
      if (memMask[idx] === 1) {
        w[idx] += dtSub * vm[idx];
      }
    }

    // 7. Integer-step update of 3D air cavity pressure p (exact passive flux coupling at k=0, k=nz-1, vent!)
    if (hasCavity) {
      const dp = cfg.airPressDamp;
      for (let k = 0; k < nz; k++) {
        const kOff = k * n2;
        const isTop = k === 0;
        const isBot = k === nz - 1;
        for (let j = 1; j < nxy - 1; j++) {
          const row = kOff + j * nxy;
          for (let i = 1; i < nxy - 1; i++) {
            const idx = row + i;
            if (cavMask[idx] === 0) continue;

            const divX = (ux[idx] - ux[idx - 1]) * invDx;
            const divY = (uy[idx] - uy[idx - nxy]) * invDy;

            // Top face velocity u_z(k-1): at k=0, downward air velocity is -kappaC * vm!
            const uzTop = isTop ? -kappaC * vm[j * nxy + i] : uz[idx - n2];
            // Bottom face velocity u_z(k): at k=nz-1 with resonant bottom head, downward velocity is +kappaC * vBot!
            const uzBot = isBot
              ? (cfg.hasBottomHead ? kappaC * state.vBot : 0)
              : uz[idx];
            const divZ = (uzBot - uzTop) * invDz;

            p[idx] = dp * p[idx] - pressCoeff * (divX + divY + divZ);
          }
        }
      }

      if (cfg.hasVent) {
        if (cfg.isOpenBottom) {
          // Open-bottom conical/cylindrical shell radiates passively across the full bottom aperture
          const botFlux = (state.uVent * cfg.ventAreaM2) / (Math.max(1, state.bottomCount) * cellVol);
          const botOff = (nz - 1) * n2;
          for (let idx2 = 0; idx2 < n2; idx2++) {
            if (bottomMask[idx2] === 1) {
              p[botOff + idx2] -= pressCoeff * botFlux;
            }
          }
        } else {
          // Outward vent volume flux drains pressure passively from ventCellIdx
          const ventFlux = (state.uVent * cfg.ventAreaM2) / cellVol;
          p[cfg.ventCellIdx] -= pressCoeff * ventFlux;
        }
      }
    }
  }

  state.lastBottomPressurePa = bottomPressureMeanPa;

  // 8. Radiate audio output from off-axis microphone pickup over the 2D membrane
  let memVelSum = 0;
  for (let idx = 0; idx < n2; idx++) {
    if (memMask[idx] === 1) {
      memVelSum += vm[idx] * state.radWeight[idx];
    }
  }
  const membraneSample = memVelSum * cfg.outputGain;
  const ventSample = cfg.hasVent
    ? (state.uVent * cfg.ventAreaM2 / Math.max(1e-4, Math.PI * cfg.radiusM * cfg.radiusM)) * 0.45 * cfg.outputGain
    : 0;

  // 9. Nonlinear snare-wire bed coupling driven strictly by bottom-cavity acoustic pressure & bottom head velocity
  let snareSample = 0;
  if (cfg.snareBuzz > 0 && hasCavity) {
    const absP = bottomPressureMeanPa < 0 ? -bottomPressureMeanPa : bottomPressureMeanPa;
    const absV = state.vBot < 0 ? -state.vBot : state.vBot;
    const pExcess = Math.max(0, absP - cfg.snarePressureThreshPa) / cfg.snarePressureNormPa;
    const vExcess = Math.max(0, absV - cfg.snareVelThreshMps) / cfg.snareVelNormMps;
    const rawDrive = Math.min(1.6, pExcess + 0.65 * vExcess);

    // Fast attack, physical wire-settling release
    const alpha = rawDrive > state.snareEnv ? 0.14 : 0.0028;
    state.snareEnv += alpha * (rawDrive - state.snareEnv);

    if (state.snareEnv > 1e-4) {
      // Deterministic xorshift32 micro-chatter modulated by live bottom-pressure polarity & slope
      let s = state.rngState | 0;
      s ^= s << 13;
      s ^= s >>> 17;
      s ^= s << 5;
      state.rngState = s;
      const white = (s / 2147483648.0);
      const pSlope = Math.min(1.0, Math.abs(bottomPressureMeanPa - state.snarePrevPBot) / 14.0);
      const excite = white * state.snareEnv * (0.45 + 0.55 * pSlope) * cfg.snareBuzz;

      // 3-band coiled steel wire resonators (derived from 3D snare-wire geoms when present)
      const [sb1, sb2, sb3] = cfg.snareBandHz ?? [1950, 3650, 6400];
      const w1 = (2 * Math.PI * sb1) / cfg.sampleRate;
      const r1 = 0.86;
      const y1 = excite + 2 * r1 * Math.cos(w1) * state.snareBp1Y1 - r1 * r1 * state.snareBp1Y2;
      state.snareBp1Y2 = state.snareBp1Y1;
      state.snareBp1Y1 = y1;

      const w2 = (2 * Math.PI * sb2) / cfg.sampleRate;
      const r2 = 0.84;
      const y2 = excite + 2 * r2 * Math.cos(w2) * state.snareBp2Y1 - r2 * r2 * state.snareBp2Y2;
      state.snareBp2Y2 = state.snareBp2Y1;
      state.snareBp2Y1 = y2;

      const w3 = (2 * Math.PI * sb3) / cfg.sampleRate;
      const r3 = 0.78;
      const y3 = excite + 2 * r3 * Math.cos(w3) * state.snareBp3Y1 - r3 * r3 * state.snareBp3Y2;
      state.snareBp3Y2 = state.snareBp3Y1;
      state.snareBp3Y1 = y3;

      snareSample = 0.16 * (0.45 * y1 + 0.42 * y2 + 0.28 * y3);
    }
    state.snarePrevPBot = bottomPressureMeanPa;
  }

  // 10. Rimshot metallic/wood hoop click transient on near-rim strikes
  let rimSample = 0;
  if (state.rimStep < state.rimTotalSteps && state.rimGain > 0) {
    const env = Math.exp(-4.5 * (state.rimStep / Math.max(1, state.rimTotalSteps)));
    let s = state.rngState | 0;
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    state.rngState = s;
    const white = (s / 2147483648.0) * env * state.rimGain;
    const wRim = (2 * Math.PI * 2850) / cfg.sampleRate;
    const rRim = 0.92;
    const yr = white + 2 * rRim * Math.cos(wRim) * state.rimY1 - rRim * rRim * state.rimY2;
    state.rimY2 = state.rimY1;
    state.rimY1 = yr;
    rimSample = 0.24 * yr;
    state.rimStep++;
  }

  state.lastMembraneSample = membraneSample;
  state.lastVentSample = ventSample;
  state.lastSnareSample = snareSample;

  const rawOut = membraneSample + ventSample + snareSample + rimSample;

  // 1-pole DC blocker + gentle saturation limiter
  const dcOut = rawOut - state.dcX1 + 0.995 * state.dcY1;
  state.dcX1 = rawOut;
  state.dcY1 = dcOut;

  return Math.abs(dcOut) <= 0.85 ? dcOut : Math.tanh(dcOut);
}

/**
 * Convenience offline renderer for tests & diagnostics: creates state, strikes the drum,
 * and renders `numSamples` of PCM plus separated membrane & snare channels.
 */
export function renderCoupledDrumPcm(
  config: CoupledDrumConfig,
  numSamples: number,
  strikeOverrides?: Parameters<typeof triggerCoupledDrumStrike>[1],
): {
  pcm: Float32Array;
  membranePcm: Float32Array;
  snarePcm: Float32Array;
  peakBottomPressurePa: number;
  state: CoupledDrumState;
} {
  const state = createCoupledDrumState(config);
  triggerCoupledDrumStrike(state, strikeOverrides);
  const pcm = new Float32Array(numSamples);
  const membranePcm = new Float32Array(numSamples);
  const snarePcm = new Float32Array(numSamples);
  let peakBottomPressurePa = 0;

  for (let i = 0; i < numSamples; i++) {
    pcm[i] = stepCoupledDrumFdtd(state);
    membranePcm[i] = state.lastMembraneSample;
    snarePcm[i] = state.lastSnareSample;
    const absP = Math.abs(state.lastBottomPressurePa);
    if (absP > peakBottomPressurePa) peakBottomPressurePa = absP;
  }

  return { pcm, membranePcm, snarePcm, peakBottomPressurePa, state };
}

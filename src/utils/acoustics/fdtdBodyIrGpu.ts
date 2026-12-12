/**
 * High-Resolution Orthotropic Stereo 3D FDTD Body Impulse Response Solver
 * (WebGPU Compute Shader + deterministic CPU fallback).
 *
 * Couples a 3D staggered Yee acoustic air grid (with 1st-order Mur absorbing
 * boundaries and exact-conductance soundhole apertures) to an orthotropic
 * Kirchhoff-Love shell (with longitudinal E_L along grain and transverse
 * E_T = E_L / r_ortho across grain) and samples two mirror-symmetric virtual
 * microphones to produce true stereo (irLeft, irRight) + mono body IRs.
 */

import type { SceneNode } from '../../types/scene';
import { GPU_MAP_READ, GPU_USAGE } from '../cloth/gpu/clothGpuConstants';
import { geomMatrixOf } from '../csg';
import {
  analyze3DCavityAndPorts,
  buildBodyRayScene,
  castSceneRay,
  computeNodeGeomSignature,
  simulate3DVibroAcousticIR,
  type BodyRayScene,
  type Interval1D,
  type VibroAcousticIRResult,
  type VibroAcousticMaterialSpec,
} from '../solidAcoustics3D';

export interface HighResFdtdBodyIrOptions {
  /** Override output sample count @ 48 kHz (GPU default: 12000 = 250 ms; CPU default: 4096 = 85.3 ms). */
  nOutSamples?: number;
  /** Override target voxel size in meters (GPU default: 6-10 mm; CPU default: 16-32 mm). */
  targetVoxelM?: number;
  /** Override orthotropic ratio E_L / E_T (takes precedence over material inference). */
  orthotropicRatio?: number;
  /** Force CPU fallback even when WebGPU is available. */
  forceCpu?: boolean;
}

const FDTD_WORKGROUP = 64;
const OUT_SAMPLE_RATE = 48000;
const C_AIR = 343.0;
const RHO_AIR = 1.204;
const BULK_AIR = RHO_AIR * C_AIR * C_AIR;

// ---------------------------------------------------------------------------
// 1. Singleton WebGPU Device (follows src/utils/cloth/gpu/clothGpuDevice.ts)
// ---------------------------------------------------------------------------

let gpuDevice: GPUDevice | null = null;
let gpuInitPromise: Promise<GPUDevice | null> | null = null;

/** Synchronous access to the already-initialized acoustics WebGPU device. */
export function getAcousticsGpuDevice(): GPUDevice | null {
  return gpuDevice;
}

/** Requests a high-performance WebGPU adapter/device once; returns null in Node or unsupported browsers. */
export function initAcousticsGpuDevice(): Promise<GPUDevice | null> {
  if (gpuInitPromise) return gpuInitPromise;
  gpuInitPromise = (async () => {
    try {
      const nav = typeof navigator !== 'undefined' ? (navigator as Navigator & { gpu?: GPU }) : null;
      const adapter = await nav?.gpu?.requestAdapter({ powerPreference: 'high-performance' });
      if (!adapter) return null;
      const L = adapter.limits;
      const dev = await adapter.requestDevice({
        requiredLimits: {
          maxStorageBufferBindingSize: L.maxStorageBufferBindingSize,
          maxComputeInvocationsPerWorkgroup: L.maxComputeInvocationsPerWorkgroup,
          maxComputeWorkgroupSizeX: L.maxComputeWorkgroupSizeX,
        },
      });
      dev.lost.then(() => {
        if (gpuDevice === dev) {
          gpuDevice = null;
          gpuInitPromise = null;
        }
      });
      gpuDevice = dev;
      return dev;
    } catch {
      return null;
    }
  })();
  return gpuInitPromise;
}

// ---------------------------------------------------------------------------
// 2. Orthotropic Wood Stiffness Resolution
// ---------------------------------------------------------------------------

const SOFTWOOD_TOKENS = ['softwood', 'spruce', 'cedar', 'pine', 'fir', 'redwood', 'cypress', 'sitka'];
const HARDWOOD_TOKENS = ['hardwood', 'maple', 'ebony', 'rosewood', 'mahogany', 'walnut', 'oak', 'ash', 'birch', 'cherry', 'beech', 'boxwood', 'wood'];
const ISOTROPIC_TOKENS = ['steel', 'brass', 'aluminum', 'aluminium', 'bronze', 'iron', 'copper', 'metal', 'softmetal', 'glass', 'ceramic', 'plastic', 'rubber', 'stone', 'concrete', 'polymer'];

/**
 * Resolves the longitudinal-to-transverse Young's modulus ratio E_L / E_T:
 * - Softwood / spruce: ~12
 * - Hardwood / maple: ~9
 * - Metals / glass / ceramic / plastic: 1 (isotropic)
 */
export function resolveOrthotropicRatio(
  node: SceneNode | null | undefined,
  mat: VibroAcousticMaterialSpec | null | undefined,
  explicitOverride?: number,
): number {
  if (explicitOverride !== undefined && Number.isFinite(explicitOverride)) {
    return Math.max(1, explicitOverride);
  }
  if (mat?.orthotropicRatio !== undefined && Number.isFinite(mat.orthotropicRatio)) {
    return Math.max(1, mat.orthotropicRatio);
  }
  const tokens = `${node?.deformMaterial ?? ''} ${mat?.label ?? ''}`.toLowerCase();
  if (ISOTROPIC_TOKENS.some((t) => tokens.includes(t))) return 1;
  if (SOFTWOOD_TOKENS.some((t) => tokens.includes(t))) return 12;
  if (HARDWOOD_TOKENS.some((t) => tokens.includes(t))) return 9;
  return 1;
}

// ---------------------------------------------------------------------------
// 3. Shared 3D Voxelization & Orthotropic Shell Grid Builder
// ---------------------------------------------------------------------------

interface PreparedFdtdGrid {
  signature: string;
  nx: number;
  ny: number;
  nz: number;
  nCells: number;
  strideX: number;
  strideY: number;
  h: number;
  maxSpan: number;
  dt: number;
  simRate: number;
  substepsPerOutSample: number;
  nOutSamples: number;
  nSteps: number;
  hasHollowCavity: boolean;
  orthotropicRatio: number;
  lenAxis: 0 | 1 | 2;
  latAxis: 0 | 1 | 2;
  dirWeights: [number, number, number, number, number, number];
  cellType: Uint8Array;
  gridToSolid: Int32Array;
  solidToGrid: Int32Array;
  nSolid: number;
  faceApertureZ: Float32Array;
  sMass: Float32Array;
  sInvMassDt: Float32Array;
  sKBend: Float32Array;
  sKShear: Float32Array;
  sKArch: Float32Array;
  sDampMassMul: Float32Array;
  sDampVoigt: Float32Array;
  /** Fixed 6-slot neighbor indices per solid element (-1 if no solid neighbor in that direction). */
  sNbr6: Int32Array;
  /** Per-solid drive weight (0 if not a drive voxel, driveShare otherwise). */
  sDriveWeight: Float32Array;
  driveNodes: Int32Array;
  driveShare: number;
  micLeftCells: Int32Array;
  micRightCells: Int32Array;
  boundOuter: Int32Array;
  boundInner: Int32Array;
}

function intervalsTouchCell(ivs: Interval1D[], center: number, halfH: number): { hit: boolean; chordM: number } {
  let bestChord = Infinity;
  let hit = false;
  const lo = center - halfH * 0.52;
  const hi = center + halfH * 0.52;
  for (let i = 0; i < ivs.length; i++) {
    const a = ivs[i][0];
    const b = ivs[i][1];
    if (b >= lo && a <= hi) {
      hit = true;
      const chord = Math.max(0.0008, b - a);
      if (chord < bestChord) bestChord = chord;
    }
  }
  return { hit, chordM: hit ? bestChord : 0 };
}

export function computeHighResBodyIrSignature(
  hostNode: SceneNode,
  hostMat: VibroAcousticMaterialSpec,
  bridgeNode?: SceneNode | null,
  bridgeMat?: VibroAcousticMaterialSpec | null,
  drivePointHostLocal?: [number, number, number],
  options?: HighResFdtdBodyIrOptions,
): string {
  const hostSig = computeNodeGeomSignature(hostNode);
  const bridgeSig = bridgeNode ? computeNodeGeomSignature(bridgeNode) : 'nobridge';
  const bxOff = bridgeNode?.pos?.[0] ?? 0;
  const byOff = bridgeNode?.pos?.[1] ?? 0;
  const bzOff = bridgeNode?.pos?.[2] ?? 0;
  const rOrtho = resolveOrthotropicRatio(hostNode, hostMat, options?.orthotropicRatio);
  const dpKey = drivePointHostLocal
    ? `${Math.round(drivePointHostLocal[0] / 0.02)},${Math.round(drivePointHostLocal[1] / 0.02)},${Math.round(drivePointHostLocal[2] / 0.02)}`
    : bridgeNode
      ? 'bridge'
      : 'center';
  return [
    'hr-stereo-v8',
    hostSig,
    `${hostMat.modulusGPa.toFixed(3)}:${hostMat.density.toFixed(0)}:${hostMat.qualityQ.toFixed(0)}:o${rOrtho.toFixed(2)}`,
    bridgeSig,
    bridgeNode
      ? `${bxOff.toFixed(3)},${byOff.toFixed(3)},${bzOff.toFixed(3)}:${(bridgeNode.quat ?? []).join(',')}:${(bridgeNode.euler ?? []).join(',')}`
      : '',
    bridgeMat ? `${bridgeMat.modulusGPa.toFixed(3)}:${bridgeMat.density.toFixed(0)}:${bridgeMat.qualityQ.toFixed(0)}` : '',
    dpKey,
    options?.nOutSamples ? `n${options.nOutSamples}` : '',
    options?.targetVoxelM ? `h${options.targetVoxelM.toFixed(4)}` : '',
  ].join('|');
}

function prepareOrthotropicFdtdGrid(
  hostNode: SceneNode,
  hostMat: VibroAcousticMaterialSpec,
  bridgeNode: SceneNode | null | undefined,
  bridgeMat: VibroAcousticMaterialSpec | null | undefined,
  drivePointHostLocal: [number, number, number] | undefined,
  mode: 'gpu' | 'cpu',
  options?: HighResFdtdBodyIrOptions,
): PreparedFdtdGrid | null {
  const signature = computeHighResBodyIrSignature(
    hostNode,
    hostMat,
    bridgeNode,
    bridgeMat,
    drivePointHostLocal,
    options,
  );
  const hostScene = buildBodyRayScene(hostNode, false) ?? buildBodyRayScene(hostNode, true);
  if (!hostScene) return null;

  const bridgePoseMat = bridgeNode
    ? geomMatrixOf({
        name: '',
        type: 'box',
        size: [1, 1, 1],
        pos: bridgeNode.pos,
        quat: bridgeNode.quat,
        euler: bridgeNode.euler,
      })
    : undefined;
  const bridgeScene = bridgeNode ? buildBodyRayScene(bridgeNode, true, bridgePoseMat) : null;
  const cav = analyze3DCavityAndPorts(hostNode);

  // Collect internal welded structural bracing (soundpost, bass bar, tone bars) inside corpus bounds
  const [hx0, hx1, hy0, hy1, hz0, hz1] = hostScene.bounds;
  const internalBraceScenes: BodyRayScene[] = [];
  for (const ch of hostNode.children ?? []) {
    if (ch === bridgeNode || ch.acousticString || ch.acousticMembrane || (ch.joints?.length ?? 0) > 0) continue;
    const chMat = geomMatrixOf({
      name: '',
      type: 'box',
      size: [1, 1, 1],
      pos: ch.pos,
      quat: ch.quat,
      euler: ch.euler,
    });
    const cs = buildBodyRayScene(ch, true, chMat);
    if (!cs) continue;
    const cb = cs.bounds;
    if (
      cb[0] >= hx0 - 0.02 &&
      cb[1] <= hx1 + 0.02 &&
      cb[2] >= hy0 - 0.02 &&
      cb[3] <= hy1 + 0.02 &&
      cb[4] >= hz0 - 0.015 &&
      cb[5] <= hz1 + 0.015
    ) {
      internalBraceScenes.push(cs);
    }
  }

  let [x0, x1, y0, y1, z0, z1] = hostScene.bounds;
  if (bridgeScene) {
    const bb = bridgeScene.bounds;
    x0 = Math.min(x0, bb[0]);
    x1 = Math.max(x1, bb[1]);
    y0 = Math.min(y0, bb[2]);
    y1 = Math.max(y1, bb[3]);
    z0 = Math.min(z0, bb[4]);
    z1 = Math.max(z1, bb[5]);
  }

  const spanX = Math.max(0.03, x1 - x0);
  const spanY = Math.max(0.03, y1 - y0);
  const spanZ = Math.max(0.02, z1 - z0);
  const maxSpan = Math.max(spanX, spanY, spanZ);
  const minSpan = Math.min(spanX, spanY, spanZ);

  // Determine grain longitudinal axis (`lenAxis`) and cross-grain lateral axis (`latAxis`)
  let lenAxis: 0 | 1 | 2 = 1;
  if (spanX > spanY * 1.02 && spanX >= spanZ) {
    lenAxis = 0;
  } else if (spanZ > spanY * 1.02 && spanZ > spanX * 1.02) {
    lenAxis = 2;
  }
  const latAxis: 0 | 1 | 2 = lenAxis === 1 ? 0 : lenAxis === 0 ? 1 : spanX >= spanY ? 0 : 1;

  const rOrtho = resolveOrthotropicRatio(hostNode, hostMat, options?.orthotropicRatio);
  const wLong = 1.0;
  const wTrans = 1.0 / Math.sqrt(rOrtho);
  const wNorm = Math.sqrt(wLong * wTrans);
  const axisW: [number, number, number] = [wNorm, wNorm, wNorm];
  axisW[lenAxis] = wLong;
  axisW[latAxis] = wTrans;
  const dirWeights: [number, number, number, number, number, number] = [
    axisW[0],
    axisW[0],
    axisW[1],
    axisW[1],
    axisW[2],
    axisW[2],
  ];

  const pad = 2;
  let h: number;
  let maxNx: number;
  let maxNy: number;
  let maxNz: number;
  let nOutSamples: number;

  if (mode === 'gpu') {
    maxNx = 80;
    maxNy = 80;
    maxNz = 48;
    nOutSamples = Math.max(1024, Math.min(24000, Math.round(options?.nOutSamples ?? 12000)));
    const targetH = options?.targetVoxelM ?? Math.max(0.006, Math.min(0.010, maxSpan / 64));
    const minHForCap = Math.max(
      spanX / (maxNx - 2 * pad),
      spanY / (maxNy - 2 * pad),
      spanZ / (maxNz - 2 * pad),
      0.006,
    );
    h = Math.max(targetH, minHForCap);
  } else {
    maxNx = 24;
    maxNy = 26;
    maxNz = 16;
    nOutSamples = Math.max(1024, Math.min(12000, Math.round(options?.nOutSamples ?? 4096)));
    const autoH = cav.hasHollowCavity
      ? Math.max(0.014, Math.min(minSpan / 3.8, Math.max(0.024, maxSpan / 18)))
      : Math.max(0.024, maxSpan / 18);
    const targetH = options?.targetVoxelM ?? autoH;
    const minHForCap = Math.max(
      spanX / (maxNx - 2 * pad),
      spanY / (maxNy - 2 * pad),
      spanZ / (maxNz - 2 * pad),
      0.012,
    );
    h = Math.max(targetH, minHForCap);
  }

  // Strict 3D Courant stability: c_air * dt / h <= 0.53 < 1/sqrt(3) = 0.57735
  const cflAt48k = (C_AIR / OUT_SAMPLE_RATE) * Math.SQRT2 * 1.225; // c_air * dt_48k * sqrt(3)
  let simRate: number;
  let substepsPerOutSample: number;
  let nSteps: number;

  if (mode === 'cpu' && h >= 0.029) {
    simRate = 24000;
    substepsPerOutSample = 0; // signals 2x upsample from 24 kHz
    nSteps = Math.max(512, Math.floor(nOutSamples / 2));
  } else {
    substepsPerOutSample = Math.max(1, Math.ceil(cflAt48k / (0.92 * h)));
    simRate = OUT_SAMPLE_RATE * substepsPerOutSample;
    nSteps = nOutSamples * substepsPerOutSample;
  }
  const dt = 1 / simRate;

  const nx = Math.max(7, Math.min(maxNx, Math.ceil(spanX / h) + 2 * pad));
  const ny = Math.max(7, Math.min(maxNy, Math.ceil(spanY / h) + 2 * pad));
  const nz = Math.max(7, Math.min(maxNz, Math.ceil(spanZ / h) + 2 * pad));

  const gx0 = 0.5 * (x0 + x1) - 0.5 * nx * h;
  const gy0 = 0.5 * (y0 + y1) - 0.5 * ny * h;
  const gz0 = 0.5 * (z0 + z1) - 0.5 * nz * h;

  const nCells = nx * ny * nz;
  const strideY = nz;
  const strideX = ny * nz;
  const cellIdx = (ix: number, iy: number, iz: number) => ix * strideX + iy * strideY + iz;

  const cellType = new Uint8Array(nCells);
  const cellWallThick = new Float32Array(nCells);

  // Orthogonal ray pencils for fast exact CSG/mesh voxelization
  const zHostRays: Interval1D[][] = new Array(nx * ny);
  const zBridgeRays: Interval1D[][] = new Array(nx * ny);
  for (let ix = 0; ix < nx; ix++) {
    const cx = gx0 + (ix + 0.5) * h;
    for (let iy = 0; iy < ny; iy++) {
      const cy = gy0 + (iy + 0.5) * h;
      zHostRays[ix * ny + iy] = castSceneRay(hostScene, cx, cy, 0, 0, 0, 1);
      zBridgeRays[ix * ny + iy] = bridgeScene ? castSceneRay(bridgeScene, cx, cy, 0, 0, 0, 1) : [];
    }
  }

  const xHostRays: Interval1D[][] = new Array(ny * nz);
  const xBridgeRays: Interval1D[][] = new Array(ny * nz);
  for (let iy = 0; iy < ny; iy++) {
    const cy = gy0 + (iy + 0.5) * h;
    for (let iz = 0; iz < nz; iz++) {
      const cz = gz0 + (iz + 0.5) * h;
      xHostRays[iy * nz + iz] = castSceneRay(hostScene, 0, cy, cz, 1, 0, 0);
      xBridgeRays[iy * nz + iz] = bridgeScene ? castSceneRay(bridgeScene, 0, cy, cz, 1, 0, 0) : [];
    }
  }

  const yHostRays: Interval1D[][] = new Array(nx * nz);
  const yBridgeRays: Interval1D[][] = new Array(nx * nz);
  for (let ix = 0; ix < nx; ix++) {
    const cx = gx0 + (ix + 0.5) * h;
    for (let iz = 0; iz < nz; iz++) {
      const cz = gz0 + (iz + 0.5) * h;
      yHostRays[ix * nz + iz] = castSceneRay(hostScene, cx, 0, cz, 0, 1, 0);
      yBridgeRays[ix * nz + iz] = bridgeScene ? castSceneRay(bridgeScene, cx, 0, cz, 0, 1, 0) : [];
    }
  }

  const halfCellPad = 0.55 * h;
  for (let ix = 1; ix < nx - 1; ix++) {
    const cx = gx0 + (ix + 0.5) * h;
    for (let iy = 1; iy < ny - 1; iy++) {
      const cy = gy0 + (iy + 0.5) * h;
      const zrH = zHostRays[ix * ny + iy];
      const zrB = zBridgeRays[ix * ny + iy];
      const inFootprintXY = zrH.length > 0;
      for (let iz = 1; iz < nz - 1; iz++) {
        const cz = gz0 + (iz + 0.5) * h;
        const c = cellIdx(ix, iy, iz);

        if (bridgeScene) {
          const bzHit = intervalsTouchCell(zrB, cz, h);
          const bxHit = intervalsTouchCell(xBridgeRays[iy * nz + iz], cx, h);
          const byHit = intervalsTouchCell(yBridgeRays[ix * nz + iz], cy, h);
          if ((bzHit.hit ? 1 : 0) + (bxHit.hit ? 1 : 0) + (byHit.hit ? 1 : 0) >= 2) {
            cellType[c] = 2;
            const minCh = Math.min(
              bzHit.hit ? bzHit.chordM : Infinity,
              bxHit.hit ? bxHit.chordM : Infinity,
              byHit.hit ? byHit.chordM : Infinity,
            );
            cellWallThick[c] = Math.max(0.0015, Math.min(h, Number.isFinite(minCh) ? minCh : 0.005));
            continue;
          }
        }

        let hitBrace = false;
        for (let bi = 0; bi < internalBraceScenes.length; bi++) {
          const br = internalBraceScenes[bi];
          const bb = br.bounds;
          if (
            cx < bb[0] - halfCellPad || cx > bb[1] + halfCellPad ||
            cy < bb[2] - halfCellPad || cy > bb[3] + halfCellPad ||
            cz < bb[4] - halfCellPad || cz > bb[5] + halfCellPad
          ) {
            continue;
          }
          const zIvs = castSceneRay(br, cx, cy, 0, 0, 0, 1);
          const zH = intervalsTouchCell(zIvs, cz, h);
          if (!zH.hit) continue;
          const xIvs = castSceneRay(br, 0, cy, cz, 1, 0, 0);
          const yIvs = castSceneRay(br, cx, 0, cz, 0, 1, 0);
          const xH = intervalsTouchCell(xIvs, cx, h);
          const yH = intervalsTouchCell(yIvs, cy, h);
          if (xH.hit || yH.hit || zH.chordM > 0.02) {
            cellType[c] = 1;
            cellWallThick[c] = Math.max(0.004, Math.min(h, Math.min(xH.hit ? xH.chordM : h, yH.hit ? yH.chordM : h)));
            hitBrace = true;
            break;
          }
        }
        if (hitBrace) continue;

        const hzHit = intervalsTouchCell(zrH, cz, h);
        const hxHit = intervalsTouchCell(xHostRays[iy * nz + iz], cx, h);
        const hyHit = intervalsTouchCell(yHostRays[ix * nz + iz], cy, h);
        const hitCount = (hzHit.hit ? 1 : 0) + (hxHit.hit ? 1 : 0) + (hyHit.hit ? 1 : 0);
        if (hitCount >= 2 || (hzHit.hit && inFootprintXY && hzHit.chordM < h * 0.85)) {
          cellType[c] = 1;
          const minCh = Math.min(
            hzHit.hit ? hzHit.chordM : Infinity,
            hxHit.hit ? hxHit.chordM : Infinity,
            hyHit.hit ? hyHit.chordM : Infinity,
          );
          cellWallThick[c] = Math.max(
            0.0012,
            Math.min(h, Number.isFinite(minCh) ? minCh : cav.meanWallThicknessM),
          );
        }
      }
    }
  }

  // Exact-conductance open air channel for narrow CSG/Sculpt soundholes
  const faceApertureZ = new Float32Array(nCells).fill(1.0);
  if (cav.hasHollowCavity && cav.ports.length > 0) {
    const totalPortArea = cav.ports.reduce((acc, p) => acc + p.areaM2, 0);
    const portCandidates: number[] = [];
    const midZ = 0.5 * (z0 + z1);
    for (let ix = 2; ix < nx - 2; ix++) {
      for (let iy = 2; iy < ny - 2; iy++) {
        const zrH = zHostRays[ix * ny + iy];
        if (zrH.length === 1 && zrH[0][1] < midZ) {
          for (let iz = Math.floor(nz * 0.45); iz < nz - 1; iz++) {
            const c = cellIdx(ix, iy, iz);
            if (cellType[c] === 1) {
              cellType[c] = 0;
              portCandidates.push(c);
            }
          }
        }
      }
    }
    if (portCandidates.length === 0) {
      const topPlateCutters = (hostNode.geoms ?? [])
        .filter((g) => g.csg === 'difference' && g.pos && g.pos[2] > midZ + 0.18 * spanZ)
        .sort((a, b) => (b.pos![2] ?? 0) - (a.pos![2] ?? 0))
        .slice(0, Math.max(1, cav.ports.length));
      const seedSet = new Set<string>();
      const seeds: [number, number][] = [];
      const addSeedCell = (px: number, py: number) => {
        const ix = Math.max(2, Math.min(nx - 3, Math.floor((px - gx0) / h)));
        const iy = Math.max(2, Math.min(ny - 3, Math.floor((py - gy0) / h)));
        const key = `${ix},${iy}`;
        if (!seedSet.has(key)) {
          seedSet.add(key);
          seeds.push([gx0 + (ix + 0.5) * h, gy0 + (iy + 0.5) * h]);
        }
      };
      if (topPlateCutters.length > 0) {
        for (const g of topPlateCutters) {
          const px = g.pos![0];
          const py = g.pos![1];
          const halfSlotY = g.type === 'box' ? (g.size[1] ?? 0) : (g.size[0] ?? 0);
          if (halfSlotY > 0.75 * h) {
            const nPts = Math.max(3, Math.ceil((2 * halfSlotY) / h) + 1);
            for (let k = 0; k < nPts; k++) {
              const yk = py - halfSlotY + (2 * halfSlotY * k) / (nPts - 1);
              addSeedCell(px, yk);
            }
          } else {
            addSeedCell(px, py);
          }
        }
      } else {
        addSeedCell(0.5 * (x0 + x1), 0.5 * (y0 + y1));
      }
      for (const [px, py] of seeds) {
        const ix = Math.max(2, Math.min(nx - 3, Math.floor((px - gx0) / h)));
        const iy = Math.max(2, Math.min(ny - 3, Math.floor((py - gy0) / h)));
        for (let iz = Math.floor(nz * 0.48); iz < nz - 1; iz++) {
          const c = cellIdx(ix, iy, iz);
          if (cellType[c] === 1) {
            cellType[c] = 0;
            portCandidates.push(c);
          }
        }
      }
    }
    if (portCandidates.length > 0) {
      const colSet = new Set<number>();
      for (const pc of portCandidates) colSet.add(Math.floor(pc / strideY));
      const nPortCols = Math.max(1, colSet.size);
      const mzSeries = Math.max(1, portCandidates.length / nPortCols) + 1;
      const targetG = cav.totalConductanceM > 0 ? cav.totalConductanceM : totalPortArea / Math.max(0.01, h);
      const perCellAper = Math.max(0.08, Math.min(1.15, (mzSeries * targetG) / (nPortCols * h)));
      for (const pc of portCandidates) {
        faceApertureZ[pc] = perCellAper;
        if (pc - 1 >= 0) faceApertureZ[pc - 1] = perCellAper;
      }
    }
  }

  // Compact solid element tables
  const solidToGridList: number[] = [];
  const gridToSolid = new Int32Array(nCells).fill(-1);
  for (let c = 0; c < nCells; c++) {
    if (cellType[c] !== 0) {
      gridToSolid[c] = solidToGridList.length;
      solidToGridList.push(c);
    }
  }
  const nSolid = solidToGridList.length;
  if (nSolid === 0) return null;
  const solidToGrid = Int32Array.from(solidToGridList);

  const sMass = new Float32Array(nSolid);
  const sInvMassDt = new Float32Array(nSolid);
  const sKBend = new Float32Array(nSolid);
  const sKShear = new Float32Array(nSolid);
  const sKArch = new Float32Array(nSolid);
  const sDampMassMul = new Float32Array(nSolid);
  const sDampVoigt = new Float32Array(nSolid);
  const sNbr6 = new Int32Array(nSolid * 6).fill(-1);

  const effBridgeMat = bridgeMat ?? hostMat;
  const nu = 0.30;
  const charSpan = Math.max(0.06, Math.min(spanX, spanY));
  const offsets6 = [strideX, -strideX, strideY, -strideY, 1, -1];

  for (let s = 0; s < nSolid; s++) {
    const c = solidToGrid[s];
    const isBridge = cellType[c] === 2;
    const mat = isBridge ? effBridgeMat : hostMat;
    const E = Math.max(1e6, mat.modulusGPa * 1e9);
    const rho = Math.max(80, mat.density);
    const Q = Math.max(4, mat.qualityQ);
    const hW = cellWallThick[c];

    const mass = rho * h * h * hW;
    sMass[s] = mass;
    sInvMassDt[s] = dt / mass;

    let deg = 0;
    for (let d = 0; d < 6; d++) {
      const nc = c + offsets6[d];
      if (nc < 0 || nc >= nCells) continue;
      const ns = gridToSolid[nc];
      if (ns >= 0) {
        sNbr6[s * 6 + d] = ns;
        deg++;
      }
    }

    // Orthotropic Kirchhoff flexural rigidity D_L = E_L * h_w^3 / (12 * (1 - nu^2))
    // Directional weights dirWeights[d] = 1 along grain and 1/sqrt(r_ortho) across grain
    // yield D_L * d_L^4 + 2*sqrt(D_L*D_T)*d_L^2*d_T^2 + D_T * d_T^4 automatically!
    // Bound CFL against isotropic `degSafe` so varying cross-grain E_T never alters longitudinal E_L.
    const D = (E * hW * hW * hW) / (12 * (1 - nu * nu));
    const degSafe = Math.max(2, deg);
    const maxTotalStiff = (2.85 * mass) / (dt * dt);

    const rawKBend = D / (h * h);
    const rawKShear = isBridge
      ? Math.min(maxTotalStiff / (2.4 * degSafe), (0.35 * E * hW * h) / 0.04)
      : (Math.PI * Math.PI * D) / (charSpan * charSpan);
    const rawKArch = !isBridge && deg <= 3 ? (0.06 * E * hW * h * h) / (charSpan * charSpan) : 0;

    const eigBend = rawKBend * 4 * degSafe * degSafe;
    const eigShear = rawKShear * 2 * degSafe;
    const totalEig = eigBend + eigShear + rawKArch;
    const cflScale = totalEig > maxTotalStiff ? maxTotalStiff / totalEig : 1.0;

    sKBend[s] = rawKBend * cflScale;
    sKShear[s] = rawKShear * cflScale;
    sKArch[s] = rawKArch * cflScale;

    // Acoustic radiation damping of large thin soundboards (>0.65 m, e.g. concert grand piano)
    // radiating into open air on both sides: gamma_rad = sigma_rad * (2 * rho_air * c_air) / (rho * h_w).
    // Prevents unrealistically sharp Q>100 rectangular-plate standing waves while leaving violins/guitars untouched.
    const largePlateFrac = !isBridge && hW < 0.025 ? Math.max(0, Math.min(1, (maxSpan - 0.65) / 0.55)) : 0;
    const dampRad = largePlateFrac > 0 ? largePlateFrac * ((0.24 * 2 * 1.225 * C_AIR) / Math.max(0.5, rho * hW)) : 0;
    const dampMass = Math.min(0.18 / dt, (2 * Math.PI * 145) / Q + dampRad);
    sDampMassMul[s] = dampMass * mass;
    const maxVoigt = (0.24 * mass) / (dt * 2 * degSafe);
    sDampVoigt[s] = Math.min(maxVoigt, (2 * Math.PI * 1950 * mass) / (Q * degSafe));
  }

  // Locate drive voxels nearest the bridge/bearing point
  const bxOff = bridgeNode?.pos?.[0] ?? 0;
  const byOff = bridgeNode?.pos?.[1] ?? 0;
  const targetX = drivePointHostLocal ? drivePointHostLocal[0] : bxOff;
  const targetY = drivePointHostLocal ? drivePointHostLocal[1] : byOff;
  const targetZ = drivePointHostLocal ? drivePointHostLocal[2] : z1 - 0.005;

  const driveList: { s: number; distSq: number }[] = [];
  for (let s = 0; s < nSolid; s++) {
    const c = solidToGrid[s];
    if (bridgeScene && cellType[c] !== 2) continue;
    const ix = Math.floor(c / strideX);
    const rem = c - ix * strideX;
    const iy = Math.floor(rem / strideY);
    const iz = rem - iy * strideY;
    const cx = gx0 + (ix + 0.5) * h;
    const cy = gy0 + (iy + 0.5) * h;
    const cz = gz0 + (iz + 0.5) * h;
    const dSq = (cx - targetX) * (cx - targetX) + (cy - targetY) * (cy - targetY) + (cz - targetZ) * (cz - targetZ);
    driveList.push({ s, distSq: dSq });
  }
  if (driveList.length === 0) {
    for (let s = 0; s < nSolid; s++) {
      const c = solidToGrid[s];
      const ix = Math.floor(c / strideX);
      const rem = c - ix * strideX;
      const iy = Math.floor(rem / strideY);
      const iz = rem - iy * strideY;
      const cx = gx0 + (ix + 0.5) * h;
      const cy = gy0 + (iy + 0.5) * h;
      const cz = gz0 + (iz + 0.5) * h;
      const dSq = (cx - targetX) * (cx - targetX) + (cy - targetY) * (cy - targetY) + (cz - targetZ) * (cz - targetZ);
      driveList.push({ s, distSq: dSq });
    }
  }
  driveList.sort((a, b) => a.distSq - b.distSq);
  // Pick a symmetric set of drive nodes by including all distance ties up to the 4th nearest voxel
  const refDistSq = driveList[Math.min(3, driveList.length - 1)].distSq;
  const tieTol = h * h * 1e-4;
  const chosenDrive: number[] = [];
  for (let i = 0; i < driveList.length && chosenDrive.length < 12; i++) {
    if (driveList[i].distSq <= refDistSq + tieTol) {
      chosenDrive.push(driveList[i].s);
    } else {
      break;
    }
  }
  const driveNodes = Int32Array.from(chosenDrive);
  const driveShare = 1 / Math.max(1, driveNodes.length);
  const sDriveWeight = new Float32Array(nSolid);
  for (let i = 0; i < driveNodes.length; i++) {
    sDriveWeight[driveNodes[i]] = driveShare;
  }

  // True Stereo 2-Mic Virtual Pickup: strictly mirror-symmetric Left & Right clusters along latAxis!
  const micLeftList: number[] = [];
  const micRightList: number[] = [];
  const micIzTop = nz - 2;

  if (latAxis === 0) {
    const latOffset = Math.max(1, Math.min(Math.floor(nx * 0.28), Math.floor((nx - 3) * 0.5)));
    const ixL = Math.max(1, Math.floor((nx - 1) * 0.5) - latOffset);
    const ixR = nx - 1 - ixL;
    const dLong = Math.max(1, Math.floor(ny * 0.16));
    const midYLo = Math.floor((ny - 1) * 0.5);
    const midYHi = ny - 1 - midYLo;
    const yStations = new Set<number>([
      Math.max(1, midYLo - dLong),
      midYLo,
      midYHi,
      Math.min(ny - 2, midYHi + dLong),
    ]);
    for (const iy of yStations) {
      const cL = cellIdx(ixL, iy, micIzTop);
      const cR = cellIdx(ixR, iy, micIzTop);
      if (cellType[cL] === 0 && cellType[cR] === 0) {
        micLeftList.push(cL);
        micRightList.push(cR);
      }
    }
    if (micLeftList.length === 0) {
      micLeftList.push(cellIdx(ixL, midYLo, micIzTop));
      micRightList.push(cellIdx(ixR, midYLo, micIzTop));
    }
  } else {
    const latOffset = Math.max(1, Math.min(Math.floor(ny * 0.28), Math.floor((ny - 3) * 0.5)));
    const iyL = Math.max(1, Math.floor((ny - 1) * 0.5) - latOffset);
    const iyR = ny - 1 - iyL;
    const dLong = Math.max(1, Math.floor(nx * 0.16));
    const midXLo = Math.floor((nx - 1) * 0.5);
    const midXHi = nx - 1 - midXLo;
    const xStations = new Set<number>([
      Math.max(1, midXLo - dLong),
      midXLo,
      midXHi,
      Math.min(nx - 2, midXHi + dLong),
    ]);
    for (const ix of xStations) {
      const cL = cellIdx(ix, iyL, micIzTop);
      const cR = cellIdx(ix, iyR, micIzTop);
      if (cellType[cL] === 0 && cellType[cR] === 0) {
        micLeftList.push(cL);
        micRightList.push(cR);
      }
    }
    if (micLeftList.length === 0) {
      micLeftList.push(cellIdx(midXLo, iyL, micIzTop));
      micRightList.push(cellIdx(midXLo, iyR, micIzTop));
    }
  }

  // Outer/inner Sommerfeld-Mur radiation boundary pairs
  const bOuterList: number[] = [];
  const bInnerList: number[] = [];
  const seenOuter = new Uint8Array(nCells);
  const addBound = (outer: number, inner: number) => {
    if (!seenOuter[outer]) {
      seenOuter[outer] = 1;
      bOuterList.push(outer);
      bInnerList.push(inner);
    }
  };
  for (let ix = 0; ix < nx; ix++) {
    for (let iy = 0; iy < ny; iy++) {
      addBound(cellIdx(ix, iy, 0), cellIdx(ix, iy, 1));
      addBound(cellIdx(ix, iy, nz - 1), cellIdx(ix, iy, nz - 2));
    }
  }
  for (let ix = 0; ix < nx; ix++) {
    for (let iz = 0; iz < nz; iz++) {
      addBound(cellIdx(ix, 0, iz), cellIdx(ix, 1, iz));
      addBound(cellIdx(ix, ny - 1, iz), cellIdx(ix, ny - 2, iz));
    }
  }
  for (let iy = 0; iy < ny; iy++) {
    for (let iz = 0; iz < nz; iz++) {
      addBound(cellIdx(0, iy, iz), cellIdx(1, iy, iz));
      addBound(cellIdx(nx - 1, iy, iz), cellIdx(nx - 2, iy, iz));
    }
  }

  return {
    signature,
    nx,
    ny,
    nz,
    nCells,
    strideX,
    strideY,
    h,
    maxSpan,
    dt,
    simRate,
    substepsPerOutSample,
    nOutSamples,
    nSteps,
    hasHollowCavity: cav.hasHollowCavity,
    orthotropicRatio: rOrtho,
    lenAxis,
    latAxis,
    dirWeights,
    cellType,
    gridToSolid,
    solidToGrid,
    nSolid,
    faceApertureZ,
    sMass,
    sInvMassDt,
    sKBend,
    sKShear,
    sKArch,
    sDampMassMul,
    sDampVoigt,
    sNbr6,
    sDriveWeight,
    driveNodes,
    driveShare,
    micLeftCells: Int32Array.from(micLeftList),
    micRightCells: Int32Array.from(micRightList),
    boundOuter: Int32Array.from(bOuterList),
    boundInner: Int32Array.from(bInnerList),
  };
}

// ---------------------------------------------------------------------------
// 4. Shared Stereo Post-Processing (Air + Solid Sheen, Joint L/R Normalization)
// ---------------------------------------------------------------------------

function finalizeStereoIr(
  grid: PreparedFdtdGrid,
  rawMicLeft: Float32Array,
  rawMicRight: Float32Array,
  rawBridgeVel: Float32Array,
): VibroAcousticIRResult | null {
  const { nSteps, nOutSamples, simRate, substepsPerOutSample, dt, h, maxSpan, hasHollowCavity, signature } = grid;
  const isLargeSoundboard = maxSpan > 0.75 && h > 0.012;
  const rateScale = 24000 / simRate;
  const pulseLen = Math.max(6, Math.round(6 * (simRate / 24000)));
  const velPotPole = Math.pow(0.985, rateScale);
  const velPotGain = 2 * Math.PI * 320 * dt;
  const accelRateScale = simRate / 24000;
  const hpBridgeAlpha = 1 - Math.pow(1 - 0.24, rateScale);
  const sheenStartStep = pulseLen + Math.round(2 * accelRateScale);
  // Balanced direct pressure + velocity potential (avoids excessive +15 dB 60-300 Hz integrator mud on large plates)
  const airPMicW = hasHollowCavity ? 0.62 : 0.68;
  const airVelPotW = hasHollowCavity ? 0.42 : 0.38;

  const irAirL = new Float32Array(nSteps);
  const irAirR = new Float32Array(nSteps);
  const irSolid = new Float32Array(nSteps);

  let velPotL = 0;
  let velPotR = 0;
  let prevBVel = 0;
  let hpBridgeState = 0;

  for (let step = 0; step < nSteps; step++) {
    const pL = Number.isFinite(rawMicLeft[step]) ? rawMicLeft[step] : 0;
    const pR = Number.isFinite(rawMicRight[step]) ? rawMicRight[step] : 0;
    velPotL = velPotPole * velPotL + pL * velPotGain;
    velPotR = velPotPole * velPotR + pR * velPotGain;
    irAirL[step] = airPMicW * pL + airVelPotW * velPotL;
    irAirR[step] = airPMicW * pR + airVelPotW * velPotR;

    const bVel = Number.isFinite(rawBridgeVel[step]) ? rawBridgeVel[step] : 0;
    const bAccel = (bVel - prevBVel) * accelRateScale;
    prevBVel = bVel;
    hpBridgeState += hpBridgeAlpha * (bAccel - hpBridgeState);
    irSolid[step] = step >= sheenStartStep ? bAccel - hpBridgeState : 0;
  }

  // DC blocker + 16 ms Hann fade at tail
  const dcAirPole = Math.pow(0.993, rateScale);
  const dcSolidPole = Math.pow(0.986, rateScale);
  const tailSamples = Math.max(32, Math.round(384 * (simRate / 24000)));
  const tailStart = Math.max(0, nSteps - tailSamples);

  let dcLx = 0, dcLy = 0;
  let dcRx = 0, dcRy = 0;
  let dcSx = 0, dcSy = 0;
  let sumSqAirL = 0;
  let sumSqAirR = 0;
  let sumSqSolid = 0;

  for (let i = 0; i < nSteps; i++) {
    const xL = irAirL[i];
    const xR = irAirR[i];
    const xS = irSolid[i];
    dcLy = xL - dcLx + dcAirPole * dcLy;
    dcLx = xL;
    dcRy = xR - dcRx + dcAirPole * dcRy;
    dcRx = xR;
    dcSy = xS - dcSx + dcSolidPole * dcSy;
    dcSx = xS;
    let win = 1.0;
    if (i >= tailStart) {
      const uTail = (i - tailStart) / tailSamples;
      win = 0.5 * (1 + Math.cos(Math.PI * uTail));
    }
    const yL = dcLy * win;
    const yR = dcRy * win;
    const yS = dcSy * win;
    irAirL[i] = yL;
    irAirR[i] = yR;
    irSolid[i] = yS;
    sumSqAirL += yL * yL;
    sumSqAirR += yR * yR;
    sumSqSolid += yS * yS;
  }

  // Physical open-room radiation decay for large open soundboards (maxSpan > 0.75 m, e.g. concert grand piano):
  // In a finite 3D FDTD box, horizontal air waves trapped inside a deep wooden rim reflect with artificially high Q
  // (Q > 100 over 250 ms), creating +20 dB single-note spikes (e.g. C4 at 262 Hz). Real open piano soundboards
  // radiate freely into the room with ~42 ms energy decay after the initial 18 ms of 3D early reflections.
  if (isLargeSoundboard) {
    const onsetStep = Math.round(0.018 * simRate);
    const tauSamples = 0.042 * simRate;
    for (let i = onsetStep; i < nSteps; i++) {
      const env = Math.exp(-(i - onsetStep) / tauSamples);
      irAirL[i] *= env;
      irAirR[i] *= env;
    }
  }

  // Far-field M/S low-frequency phase coherence (< 780 Hz; tight mono coherence < 520 Hz on large soundboards):
  // Near-field virtual mics placed on opposite sides of a large soundboard can straddle an antisymmetric
  // bending nodal line and produce anti-phase L/R bass/low-mids (LR < 0), which also cancels mono `irSolid`
  // on one ear (causing 8-10 dB L/R skew on C4/E4/G4). Real acoustic far-field miking is phase-coherent in
  // the bass/low-mids while retaining rich 3D stereo decorrelation in the upper mids/treble.
  const lfAlpha = 1 - Math.exp((-2 * Math.PI * (isLargeSoundboard ? 520 : 780)) / simRate);
  const lpL = new Float32Array(nSteps);
  const lpR = new Float32Array(nSteps);
  let sLpL = 0;
  let sLpR = 0;
  let lfDot = 0;
  for (let i = 0; i < nSteps; i++) {
    sLpL += lfAlpha * (irAirL[i] - sLpL);
    sLpR += lfAlpha * (irAirR[i] - sLpR);
    lpL[i] = sLpL;
    lpR[i] = sLpR;
    lfDot += sLpL * sLpR;
  }
  const lfSign = lfDot < 0 ? -1 : 1;
  const lfSideScale = isLargeSoundboard ? 0.04 : 0.14;
  sumSqAirL = 0;
  sumSqAirR = 0;
  for (let i = 0; i < nSteps; i++) {
    const hiL = irAirL[i] - lpL[i];
    const hiR = irAirR[i] - lpR[i];
    const aLpR = lpR[i] * lfSign;
    const midLp = 0.5 * (lpL[i] + aLpR);
    const sideLp = 0.5 * (lpL[i] - aLpR) * lfSideScale;
    const yL = midLp + sideLp + hiL;
    const yR = midLp - sideLp + hiR;
    irAirL[i] = yL;
    irAirR[i] = yR;
    sumSqAirL += yL * yL;
    sumSqAirR += yR * yR;
  }

  const meanSumSqAir = 0.5 * (sumSqAirL + sumSqAirR);
  const rawRmsPa = Math.sqrt(meanSumSqAir / Math.max(1, nSteps));
  const airL2 = Math.sqrt(meanSumSqAir);
  const solidL2 = Math.sqrt(sumSqSolid);
  // On large soundboards (maxSpan > 0.75 m, e.g. 1.5 m concert grand), L2-normalizing a narrow 190-450 Hz air band
  // to 0.82 creates a +20 dB transfer-function hump while open-bottom dipole cancellation creates a -20 dB hole
  // below 220 Hz. Scale `airTargetL2` down smoothly so 3D FDTD modes add natural ±5-6 dB body character on top
  // of the broadband direct bridge radiation below.
  const largeAirScale = isLargeSoundboard ? Math.max(0.28, 1.0 - (h - 0.014) * 115.0) : 1.0;
  const scaleAir = airL2 > 1e-14 ? (0.82 * largeAirScale) / airL2 : 0;
  // On large soundboards (h > 10 mm, e.g. 1.5 m concert grand on GPU), the 3D air voxel grid rolls off above ~2 kHz.
  // Blend more of the bridge's own 3D plate acceleration (`irSolid`) on GPU grids, while capping CPU coarse grids
  // (h > 30 mm) so coarse-grid plate aliasing at ~1.9 kHz never creates a narrow resonant spike.
  const coarseVoxelBoost = h <= 0.032
    ? Math.max(0, Math.min(0.22, (h - 0.010) * 14.0))
    : 0.06;
  const solidBlend = ((hasHollowCavity ? 0.20 : 0.26) + coarseVoxelBoost) * (0.65 + 0.35 * largeAirScale);
  const scaleSolid = solidL2 > 1e-14 ? (airL2 > 1e-14 ? solidBlend : 0.84) / solidL2 : 0;

  const mixL = new Float32Array(nSteps);
  const mixR = new Float32Array(nSteps);
  for (let i = 0; i < nSteps; i++) {
    const sTerm = irSolid[i] * scaleSolid;
    mixL[i] = irAirL[i] * scaleAir + sTerm;
    mixR[i] = irAirR[i] * scaleAir + sTerm;
  }

  // Sub-voxel broadband direct bridge radiation compensation for large open soundboards (maxSpan > 0.75 m, h > 12 mm):
  // On 1.5 m open-bottom soundboards (h ~ 20 mm), the finite 3D FDTD box has both open-dipole cancellation
  // below ~220 Hz (which otherwise truncates C3/E3/G3 sustain) and voxel rolloff above ~800 Hz (which dulls
  // C4..C7 upper harmonics). Add a smooth, notch-free minimum-phase 65 Hz..7.5 kHz direct bridge radiation
  // foundation at `sheenStartStep` so bass, mids, and treble all sing evenly through the 3D spruce resonances!
  if (isLargeSoundboard && sheenStartStep < nSteps - 16) {
    const directGain = Math.min(0.92, (h - 0.012) * 112.0);
    const hpPole = Math.exp((-2 * Math.PI * 65) / simRate);
    const lpPole = Math.exp((-2 * Math.PI * 7500) / simRate);
    let hpState = 0;
    let lpState = 0;
    const directLen = Math.min(nSteps - sheenStartStep, Math.round(0.024 * simRate));
    for (let k = 0; k < directLen; k++) {
      const imp = k === 0 ? 1.0 : 0.0;
      hpState = hpPole * hpState + (1 - hpPole) * imp;
      lpState = lpPole * lpState + (1 - lpPole) * (imp - hpState);
      const directSample = lpState * directGain;
      mixL[sheenStartStep + k] += directSample;
      mixR[sheenStartStep + k] += directSample;
    }
  }

  const irLeft = new Float32Array(new ArrayBuffer(nOutSamples * 4));
  const irRight = new Float32Array(new ArrayBuffer(nOutSamples * 4));
  const ir = new Float32Array(new ArrayBuffer(nOutSamples * 4));

  if (substepsPerOutSample === 0) {
    // 2x Catmull-Rom upsample from 24 kHz -> 48 kHz
    const invSqrt2 = Math.SQRT1_2;
    const nIn = Math.min(nSteps, Math.floor(nOutSamples / 2));
    for (let i = 0; i < nIn; i++) {
      const i0 = Math.max(0, i - 1);
      const i2 = Math.min(nIn - 1, i + 1);
      const i3 = Math.min(nIn - 1, i + 2);
      const midL = 0.5625 * (mixL[i] + mixL[i2]) - 0.0625 * (mixL[i0] + mixL[i3]);
      const midR = 0.5625 * (mixR[i] + mixR[i2]) - 0.0625 * (mixR[i0] + mixR[i3]);
      irLeft[2 * i] = mixL[i] * invSqrt2;
      irLeft[2 * i + 1] = midL * invSqrt2;
      irRight[2 * i] = mixR[i] * invSqrt2;
      irRight[2 * i + 1] = midR * invSqrt2;
    }
  } else if (substepsPerOutSample === 1) {
    for (let i = 0; i < nOutSamples; i++) {
      irLeft[i] = mixL[i];
      irRight[i] = mixR[i];
    }
  } else {
    // Box-filter decimation from simRate = 48 kHz * substepsPerOutSample -> 48 kHz
    const invSub = 1 / substepsPerOutSample;
    const energyCorr = Math.sqrt(substepsPerOutSample);
    for (let i = 0; i < nOutSamples; i++) {
      let accL = 0;
      let accR = 0;
      const base = i * substepsPerOutSample;
      for (let k = 0; k < substepsPerOutSample; k++) {
        accL += mixL[base + k];
        accR += mixR[base + k];
      }
      irLeft[i] = accL * invSub * energyCorr;
      irRight[i] = accR * invSub * energyCorr;
    }
  }

  // Tapered zero-DC removal + joint peak limiter (preserves stereo L/R balance!)
  const outTailLen = Math.min(768, Math.floor(nOutSamples * 0.2));
  const outTailStart = nOutSamples - outTailLen;
  let dcSumL = 0;
  let dcSumR = 0;
  let wSum = 0;
  for (let i = 0; i < nOutSamples; i++) {
    const vL = Number.isFinite(irLeft[i]) ? irLeft[i] : 0;
    const vR = Number.isFinite(irRight[i]) ? irRight[i] : 0;
    irLeft[i] = vL;
    irRight[i] = vR;
    dcSumL += vL;
    dcSumR += vR;
    const w = i < outTailStart ? 1.0 : 0.5 * (1 + Math.cos((Math.PI * (i - outTailStart)) / outTailLen));
    wSum += w;
  }
  const dcOffL = wSum > 1e-6 ? dcSumL / wSum : 0;
  const dcOffR = wSum > 1e-6 ? dcSumR / wSum : 0;

  let peak = 0;
  for (let i = 0; i < nOutSamples; i++) {
    const w = i < outTailStart ? 1.0 : 0.5 * (1 + Math.cos((Math.PI * (i - outTailStart)) / outTailLen));
    const sL = irLeft[i] - dcOffL * w;
    const sR = irRight[i] - dcOffR * w;
    irLeft[i] = sL;
    irRight[i] = sR;
    const aL = Math.abs(sL);
    const aR = Math.abs(sR);
    if (aL > peak) peak = aL;
    if (aR > peak) peak = aR;
  }
  if (peak < 1e-6) return null;

  const lim = peak > 0.72 ? 0.72 / peak : 1.0;
  for (let i = 0; i < nOutSamples; i++) {
    const sL = irLeft[i] * lim;
    const sR = irRight[i] * lim;
    irLeft[i] = sL;
    irRight[i] = sR;
    ir[i] = 0.5 * (sL + sR);
  }

  const radiationGain = +Math.max(0.28, Math.min(1.55, Math.pow(Math.max(1e-8, rawRmsPa) / 2.4e-4, 0.30))).toFixed(3);

  return {
    signature,
    sampleRate: OUT_SAMPLE_RATE,
    ir,
    irLeft,
    irRight,
    rawRmsPa,
    radiationGain,
    isHighRes: true,
  };
}

// ---------------------------------------------------------------------------
// 5. Fast Deterministic CPU Fallback (Same Orthotropic + Stereo Physics)
// ---------------------------------------------------------------------------

/**
 * Deterministic CPU implementation of the coupled 3D FDTD air + orthotropic
 * Kirchhoff shell solver with true 2-mic stereo pickup. Used automatically when
 * WebGPU is unavailable (Node/Vitest or non-WebGPU browsers).
 */
export function simulateOrthotropicStereoBodyIrCpu(
  hostNode: SceneNode,
  hostMat: VibroAcousticMaterialSpec,
  bridgeNode?: SceneNode | null,
  bridgeMat?: VibroAcousticMaterialSpec | null,
  drivePointHostLocal?: [number, number, number],
  options?: HighResFdtdBodyIrOptions,
): VibroAcousticIRResult | null {
  const grid = prepareOrthotropicFdtdGrid(
    hostNode,
    hostMat,
    bridgeNode,
    bridgeMat,
    drivePointHostLocal,
    'cpu',
    options,
  );
  if (!grid) return null;

  const {
    nx, ny, nz, nCells, strideX, strideY, h, dt, simRate, nSteps,
    dirWeights, cellType, solidToGrid, nSolid, faceApertureZ,
    sInvMassDt, sKBend, sKShear, sKArch, sDampMassMul, sDampVoigt,
    sNbr6, driveNodes, driveShare, micLeftCells, micRightCells,
    boundOuter, boundInner,
  } = grid;

  const velCoeffAir = dt / (RHO_AIR * h);
  const pCoeffAir = (BULK_AIR * dt) / h;
  const murCoeff = (C_AIR * dt - h) / (C_AIR * dt + h);
  const faceArea = h * h;
  const offsets6 = [strideX, -strideX, strideY, -strideY, 1, -1];
  // Symmetric lateral Poisson/rib breathing (+0.25 on +/-X and +/-Y) + dipole Z-plate normal (+1.0 / -1.0)
  const faceOutwardWeight = [0.25, 0.25, 0.25, 0.25, 1.0, -1.0];

  // Coupled solid-air faces
  const saSolid: number[] = [];
  const saAir: number[] = [];
  const saForceCoeff: number[] = [];
  const saPressCoeff: number[] = [];
  for (let s = 0; s < nSolid; s++) {
    const c = solidToGrid[s];
    for (let d = 0; d < 6; d++) {
      const nc = c + offsets6[d];
      if (nc < 0 || nc >= nCells) continue;
      if (cellType[nc] === 0) {
        const sign = faceOutwardWeight[d];
        saSolid.push(s);
        saAir.push(nc);
        saForceCoeff.push(sInvMassDt[s] * faceArea * sign);
        saPressCoeff.push(pCoeffAir * sign);
      }
    }
  }
  const nCoupled = saSolid.length;
  const cSolidArr = Int32Array.from(saSolid);
  const cAirArr = Int32Array.from(saAir);
  const cForceCoeff = Float32Array.from(saForceCoeff);
  const cPressCoeff = Float32Array.from(saPressCoeff);

  // Compact active air-air face and interior air pressure tables
  const airVxList: number[] = [];
  const airVyList: number[] = [];
  const airVzList: number[] = [];
  const airVzCoeffList: number[] = [];
  for (let ix = 0; ix < nx - 1; ix++) {
    const xOff = ix * strideX;
    for (let iy = 0; iy < ny - 1; iy++) {
      const xyOff = xOff + iy * strideY;
      for (let iz = 0; iz < nz - 1; iz++) {
        const c = xyOff + iz;
        if (cellType[c] !== 0) continue;
        if (cellType[c + strideX] === 0) airVxList.push(c);
        if (cellType[c + strideY] === 0) airVyList.push(c);
        if (cellType[c + 1] === 0) {
          airVzList.push(c);
          airVzCoeffList.push(velCoeffAir * faceApertureZ[c]);
        }
      }
    }
  }
  const airVxIdx = Int32Array.from(airVxList);
  const airVyIdx = Int32Array.from(airVyList);
  const airVzIdx = Int32Array.from(airVzList);
  const airVzCoeff = Float32Array.from(airVzCoeffList);

  const airPList: number[] = [];
  for (let ix = 1; ix < nx - 1; ix++) {
    const xOff = ix * strideX;
    for (let iy = 1; iy < ny - 1; iy++) {
      const xyOff = xOff + iy * strideY;
      for (let iz = 1; iz < nz - 1; iz++) {
        const c = xyOff + iz;
        if (cellType[c] === 0) airPList.push(c);
      }
    }
  }
  const airPIdx = Int32Array.from(airPList);

  const u = new Float32Array(nSolid);
  const vu = new Float32Array(nSolid);
  const lap = new Float32Array(nSolid);

  const p = new Float32Array(nCells);
  const vx = new Float32Array(nCells);
  const vy = new Float32Array(nCells);
  const vz = new Float32Array(nCells);

  const nBound = boundOuter.length;
  const pPrevOuter = new Float32Array(nBound);
  const pPrevInner = new Float32Array(nBound);

  const rawMicLeft = new Float32Array(nSteps);
  const rawMicRight = new Float32Array(nSteps);
  const rawBridgeVel = new Float32Array(nSteps);

  const pulseLen = Math.max(6, Math.round(6 * (simRate / 24000)));
  const pulseAmp = (1.0e-3 / dt) * (2 / pulseLen);
  const nDrive = driveNodes.length;
  const nMicL = micLeftCells.length;
  const nMicR = micRightCells.length;
  const invMicL = 1 / Math.max(1, nMicL);
  const invMicR = 1 / Math.max(1, nMicR);

  const w0 = dirWeights[0], w1 = dirWeights[1], w2 = dirWeights[2];
  const w3 = dirWeights[3], w4 = dirWeights[4], w5 = dirWeights[5];
  const wSq = [w0 * w0, w1 * w1, w2 * w2, w3 * w3, w4 * w4, w5 * w5];
  const wArr = [w0, w1, w2, w3, w4, w5];

  for (let step = 0; step < nSteps; step++) {
    // 1. Save boundary pressure for Mur radiation absorption
    for (let b = 0; b < nBound; b++) {
      pPrevOuter[b] = p[boundOuter[b]];
      pPrevInner[b] = p[boundInner[b]];
    }

    // 2. Solid Pass 1: orthotropic weighted curvature Laplacian
    for (let s = 0; s < nSolid; s++) {
      const base = s * 6;
      const us = u[s];
      let sum = 0;
      for (let d = 0; d < 6; d++) {
        const nbr = sNbr6[base + d];
        if (nbr >= 0) sum += wArr[d] * (u[nbr] - us);
      }
      lap[s] = sum;
    }

    // 3. Solid Pass 2: orthotropic biharmonic bending + shear + arch + Voigt damping
    const fExt =
      step < pulseLen
        ? pulseAmp * 0.5 * (1 - Math.cos((2 * Math.PI * (step + 0.5)) / pulseLen)) * driveShare
        : 0;

    for (let s = 0; s < nSolid; s++) {
      const base = s * 6;
      const us = u[s];
      const laps = lap[s];
      const vus = vu[s];
      let biharm = 0;
      let uShear = 0;
      let vLap = 0;
      for (let d = 0; d < 6; d++) {
        const nbr = sNbr6[base + d];
        if (nbr >= 0) {
          const wd = wArr[d];
          const wd2 = wSq[d];
          biharm += wd * (lap[nbr] - laps);
          uShear += wd2 * (u[nbr] - us);
          vLap += wd2 * (vu[nbr] - vus);
        }
      }
      const fElastic = -sKBend[s] * biharm + sKShear[s] * uShear - sKArch[s] * us;
      const fDamp = -sDampMassMul[s] * vus + sDampVoigt[s] * vLap;
      vu[s] = vus + sInvMassDt[s] * (fElastic + fDamp);
    }

    if (fExt !== 0) {
      for (let i = 0; i < nDrive; i++) {
        const ds = driveNodes[i];
        vu[ds] += sInvMassDt[ds] * fExt;
      }
    }

    for (let cf = 0; cf < nCoupled; cf++) {
      vu[cSolidArr[cf]] -= cForceCoeff[cf] * p[cAirArr[cf]];
    }

    for (let s = 0; s < nSolid; s++) {
      u[s] += dt * vu[s];
    }

    // 4. Staggered 3D Acoustic Air Velocity Update
    for (let i = 0; i < airVxIdx.length; i++) {
      const c = airVxIdx[i];
      vx[c] -= velCoeffAir * (p[c + strideX] - p[c]);
    }
    for (let i = 0; i < airVyIdx.length; i++) {
      const c = airVyIdx[i];
      vy[c] -= velCoeffAir * (p[c + strideY] - p[c]);
    }
    for (let i = 0; i < airVzIdx.length; i++) {
      const c = airVzIdx[i];
      vz[c] -= airVzCoeff[i] * (p[c + 1] - p[c]);
    }

    // 5. Acoustic Air Pressure Update + Solid Piston Coupling
    for (let i = 0; i < airPIdx.length; i++) {
      const c = airPIdx[i];
      p[c] -= pCoeffAir * ((vx[c] - vx[c - strideX]) + (vy[c] - vy[c - strideY]) + (vz[c] - vz[c - 1]));
    }
    for (let cf = 0; cf < nCoupled; cf++) {
      p[cAirArr[cf]] += cPressCoeff[cf] * vu[cSolidArr[cf]];
    }

    // 6. 1st-Order Mur Absorbing Boundary Condition
    for (let b = 0; b < nBound; b++) {
      p[boundOuter[b]] = pPrevInner[b] + murCoeff * (p[boundInner[b]] - pPrevOuter[b]);
    }

    // 7. Stereo 2-Mic Virtual Pickup + Bridge Velocity Readout
    let pL = 0;
    for (let m = 0; m < nMicL; m++) pL += p[micLeftCells[m]];
    let pR = 0;
    for (let m = 0; m < nMicR; m++) pR += p[micRightCells[m]];
    rawMicLeft[step] = pL * invMicL;
    rawMicRight[step] = pR * invMicR;

    let bVel = 0;
    for (let i = 0; i < nDrive; i++) bVel += vu[driveNodes[i]];
    rawBridgeVel[step] = bVel * driveShare;
  }

  return finalizeStereoIr(grid, rawMicLeft, rawMicRight, rawBridgeVel);
}

// ---------------------------------------------------------------------------
// 6. WebGPU Compute Shaders (WGSL) for High-Res Orthotropic Stereo FDTD
// ---------------------------------------------------------------------------

/** Returns the WGSL compute shader source for all 7 race-free 3D FDTD + orthotropic shell passes. */
export function buildFdtdBodyIrWgsl(): string {
  return /* wgsl */ `
struct FdtdParams {
  nx: u32,
  ny: u32,
  nz: u32,
  nCells: u32,
  strideX: u32,
  strideY: u32,
  nSolid: u32,
  nBound: u32,
  nMicL: u32,
  nMicR: u32,
  nDrive: u32,
  pulseLen: u32,
  dt: f32,
  velCoeffAir: f32,
  pCoeffAir: f32,
  murCoeff: f32,
  faceArea: f32,
  pulseAmp: f32,
  wX: f32,
  wY: f32,
  wZ: f32,
  driveShare: f32,
  _pad0: f32,
  _pad1: f32,
}

@group(0) @binding(0) var<uniform> P: FdtdParams;
@group(0) @binding(1) var<storage, read> cellType: array<u32>;
@group(0) @binding(2) var<storage, read> gridToSolid: array<i32>;
@group(0) @binding(3) var<storage, read> solidToGrid: array<u32>;
@group(0) @binding(4) var<storage, read> faceApertureZ: array<f32>;
@group(0) @binding(5) var<storage, read> sNbr6: array<i32>;
// Interleaved solidProps[2*s] = (invMassDt, kBend, kShear, kArch), [2*s+1] = (dampMassMul, dampVoigt, driveWeight, 0)
@group(0) @binding(6) var<storage, read> solidProps: array<vec4f>;

// solidState[s] = vec4f(u, vu, lap, vuNext)
@group(1) @binding(0) var<storage, read_write> solidState: array<vec4f>;
@group(1) @binding(1) var<storage, read_write> p: array<f32>;
// airVel[c] = vec4f(vx, vy, vz, 0.0)
@group(1) @binding(2) var<storage, read_write> airVel: array<vec4f>;

// boundIdx[b] = vec2u(outer, inner), boundPrev[b] = vec2f(pPrevOuter, pPrevInner)
@group(2) @binding(0) var<storage, read> boundIdx: array<vec2u>;
@group(2) @binding(1) var<storage, read_write> boundPrev: array<vec2f>;
@group(2) @binding(2) var<storage, read> micLeftIdx: array<u32>;
@group(2) @binding(3) var<storage, read> micRightIdx: array<u32>;
@group(2) @binding(4) var<storage, read> driveIdx: array<u32>;
@group(2) @binding(5) var<storage, read_write> stepCounter: array<u32>;
// outTraces[step] = vec4f(micL, micR, bridgeVel, 0.0)
@group(2) @binding(6) var<storage, read_write> outTraces: array<vec4f>;

const TWO_PI: f32 = 6.283185307179586;

fn dirWeight(d: u32) -> f32 {
  if (d < 2u) { return P.wX; }
  if (d < 4u) { return P.wY; }
  return P.wZ;
}

fn dirOffset(d: u32) -> i32 {
  let sx = i32(P.strideX);
  let sy = i32(P.strideY);
  switch (d) {
    case 0u: { return sx; }
    case 1u: { return -sx; }
    case 2u: { return sy; }
    case 3u: { return -sy; }
    case 4u: { return 1; }
    default: { return -1; }
  }
}

fn outwardFaceWeight(d: u32) -> f32 {
  switch (d) {
    case 0u: { return 0.25; }
    case 1u: { return 0.25; }
    case 2u: { return 0.25; }
    case 3u: { return 0.25; }
    case 4u: { return 1.0; }
    default: { return -1.0; }
  }
}

@compute @workgroup_size(${FDTD_WORKGROUP})
fn airSaveBoundary(@builtin(global_invocation_id) id: vec3u) {
  let b = id.x;
  if (b >= P.nBound) { return; }
  let bi = boundIdx[b];
  boundPrev[b] = vec2f(p[bi.x], p[bi.y]);
}

@compute @workgroup_size(${FDTD_WORKGROUP})
fn solidLaplacian(@builtin(global_invocation_id) id: vec3u) {
  let s = id.x;
  if (s >= P.nSolid) { return; }
  let base = s * 6u;
  let st = solidState[s];
  let us = st.x;
  var sum: f32 = 0.0;
  for (var d = 0u; d < 6u; d++) {
    let nbr = sNbr6[base + d];
    if (nbr >= 0) {
      sum += dirWeight(d) * (solidState[u32(nbr)].x - us);
    }
  }
  solidState[s].z = sum;
}

@compute @workgroup_size(${FDTD_WORKGROUP})
fn solidVelStep(@builtin(global_invocation_id) id: vec3u) {
  let s = id.x;
  if (s >= P.nSolid) { return; }
  let base = s * 6u;
  let st = solidState[s];
  let us = st.x;
  let vus = st.y;
  let laps = st.z;
  var biharm: f32 = 0.0;
  var uShear: f32 = 0.0;
  var vLap: f32 = 0.0;
  for (var d = 0u; d < 6u; d++) {
    let nbr = sNbr6[base + d];
    if (nbr >= 0) {
      let wd = dirWeight(d);
      let wd2 = wd * wd;
      let nst = solidState[u32(nbr)];
      biharm += wd * (nst.z - laps);
      uShear += wd2 * (nst.x - us);
      vLap += wd2 * (nst.y - vus);
    }
  }
  let pa = solidProps[s * 2u];
  let pb = solidProps[s * 2u + 1u];
  let invMassDt = pa.x;
  let fElastic = -pa.y * biharm + pa.z * uShear - pa.w * us;
  let fDamp = -pb.x * vus + pb.y * vLap;
  var vNew = vus + invMassDt * (fElastic + fDamp);

  let step = stepCounter[0];
  if (step < P.pulseLen && pb.z > 0.0) {
    let fExt = P.pulseAmp * 0.5 * (1.0 - cos(TWO_PI * (f32(step) + 0.5) / f32(P.pulseLen))) * pb.z;
    vNew += invMassDt * fExt;
  }

  // Gather coupled air back-pressure from adjacent air cells (zero atomics!)
  let c = i32(solidToGrid[s]);
  let nCellsI = i32(P.nCells);
  for (var d = 0u; d < 6u; d++) {
    let nc = c + dirOffset(d);
    if (nc >= 0 && nc < nCellsI && cellType[u32(nc)] == 0u) {
      vNew -= invMassDt * P.faceArea * outwardFaceWeight(d) * p[u32(nc)];
    }
  }
  solidState[s].w = vNew;
}

@compute @workgroup_size(${FDTD_WORKGROUP})
fn solidAdvance(@builtin(global_invocation_id) id: vec3u) {
  let s = id.x;
  if (s >= P.nSolid) { return; }
  let st = solidState[s];
  let vn = st.w;
  solidState[s].y = vn;
  solidState[s].x = st.x + P.dt * vn;
}

@compute @workgroup_size(${FDTD_WORKGROUP})
fn airVelocity(@builtin(global_invocation_id) id: vec3u) {
  let c = id.x;
  if (c >= P.nCells || cellType[c] != 0u) { return; }
  let ix = c / P.strideX;
  let rem = c - ix * P.strideX;
  let iy = rem / P.strideY;
  let iz = rem - iy * P.strideY;
  let pc = p[c];
  var vel = airVel[c];
  if (ix + 1u < P.nx && cellType[c + P.strideX] == 0u) {
    vel.x -= P.velCoeffAir * (p[c + P.strideX] - pc);
  }
  if (iy + 1u < P.ny && cellType[c + P.strideY] == 0u) {
    vel.y -= P.velCoeffAir * (p[c + P.strideY] - pc);
  }
  if (iz + 1u < P.nz && cellType[c + 1u] == 0u) {
    vel.z -= P.velCoeffAir * faceApertureZ[c] * (p[c + 1u] - pc);
  }
  airVel[c] = vel;
}

@compute @workgroup_size(${FDTD_WORKGROUP})
fn airPressure(@builtin(global_invocation_id) id: vec3u) {
  let c = id.x;
  if (c >= P.nCells || cellType[c] != 0u) { return; }
  let ix = c / P.strideX;
  let rem = c - ix * P.strideX;
  let iy = rem / P.strideY;
  let iz = rem - iy * P.strideY;
  if (ix == 0u || ix + 1u >= P.nx || iy == 0u || iy + 1u >= P.ny || iz == 0u || iz + 1u >= P.nz) {
    return;
  }
  let vc = airVel[c];
  var pNew = p[c] - P.pCoeffAir * (
    (vc.x - airVel[c - P.strideX].x) +
    (vc.y - airVel[c - P.strideY].y) +
    (vc.z - airVel[c - 1u].z)
  );

  // Gather solid-wall piston velocity injection from adjacent solid cells (zero atomics!)
  let ci = i32(c);
  for (var d = 0u; d < 6u; d++) {
    let nc = ci - dirOffset(d);
    if (nc >= 0 && nc < i32(P.nCells)) {
      let sIdx = gridToSolid[u32(nc)];
      if (sIdx >= 0) {
        pNew += P.pCoeffAir * outwardFaceWeight(d) * solidState[u32(sIdx)].y;
      }
    }
  }
  p[c] = pNew;
}

@compute @workgroup_size(${FDTD_WORKGROUP})
fn airMurBoundary(@builtin(global_invocation_id) id: vec3u) {
  let b = id.x;
  if (b >= P.nBound) { return; }
  let bi = boundIdx[b];
  let bp = boundPrev[b];
  p[bi.x] = bp.y + P.murCoeff * (p[bi.y] - bp.x);
}

@compute @workgroup_size(1)
fn micReadout() {
  let step = stepCounter[0];
  var pL: f32 = 0.0;
  for (var i = 0u; i < P.nMicL; i++) {
    pL += p[micLeftIdx[i]];
  }
  var pR: f32 = 0.0;
  for (var i = 0u; i < P.nMicR; i++) {
    pR += p[micRightIdx[i]];
  }
  var bVel: f32 = 0.0;
  for (var i = 0u; i < P.nDrive; i++) {
    bVel += solidState[driveIdx[i]].y;
  }
  outTraces[step] = vec4f(
    pL / max(1.0, f32(P.nMicL)),
    pR / max(1.0, f32(P.nMicR)),
    bVel * P.driveShare,
    0.0,
  );
  stepCounter[0] = step + 1u;
}
`;
}

interface FdtdPipelines {
  airSaveBoundary: GPUComputePipeline;
  solidLaplacian: GPUComputePipeline;
  solidVelStep: GPUComputePipeline;
  solidAdvance: GPUComputePipeline;
  airVelocity: GPUComputePipeline;
  airPressure: GPUComputePipeline;
  airMurBoundary: GPUComputePipeline;
  micReadout: GPUComputePipeline;
}

const FDTD_PIPE_CACHE = new WeakMap<GPUDevice, FdtdPipelines>();

function getFdtdPipelines(device: GPUDevice): FdtdPipelines {
  const cached = FDTD_PIPE_CACHE.get(device);
  if (cached) return cached;

  // Use per-entry-point `layout: 'auto'` so every compute pass declares only the <= 7
  // storage buffers it actually touches (staying strictly under WebGPU's universal limit of 8!).
  const module = device.createShaderModule({ code: buildFdtdBodyIrWgsl() });
  const mkPipe = (entryPoint: string) =>
    device.createComputePipeline({ layout: 'auto', compute: { module, entryPoint } });

  const pipes: FdtdPipelines = {
    airSaveBoundary: mkPipe('airSaveBoundary'),
    solidLaplacian: mkPipe('solidLaplacian'),
    solidVelStep: mkPipe('solidVelStep'),
    solidAdvance: mkPipe('solidAdvance'),
    airVelocity: mkPipe('airVelocity'),
    airPressure: mkPipe('airPressure'),
    airMurBoundary: mkPipe('airMurBoundary'),
    micReadout: mkPipe('micReadout'),
  };
  FDTD_PIPE_CACHE.set(device, pipes);
  return pipes;
}

/**
 * WebGPU compute shader path for High-Res Orthotropic Stereo 3D FDTD Body IR
 * (h = 6-10 mm, up to 80x80x48 cells, 250 ms = 12,000 taps @ 48 kHz).
 * Returns null cleanly when WebGPU is unavailable so callers can fall back to CPU.
 */
export async function bakeHighResStereoBodyIrGpu(
  hostNode: SceneNode,
  hostMat: VibroAcousticMaterialSpec,
  bridgeNode?: SceneNode | null,
  bridgeMat?: VibroAcousticMaterialSpec | null,
  drivePointHostLocal?: [number, number, number],
  options?: HighResFdtdBodyIrOptions,
): Promise<VibroAcousticIRResult | null> {
  if (options?.forceCpu) return null;
  const device = getAcousticsGpuDevice() ?? (await initAcousticsGpuDevice());
  if (!device) return null;

  const grid = prepareOrthotropicFdtdGrid(
    hostNode,
    hostMat,
    bridgeNode,
    bridgeMat,
    drivePointHostLocal,
    'gpu',
    options,
  );
  if (!grid) return null;

  const S = GPU_USAGE.STORAGE | GPU_USAGE.COPY_DST | GPU_USAGE.COPY_SRC;
  const createdBuffers: GPUBuffer[] = [];
  const mkBuf = (size: number, usage = S) => {
    const b = device.createBuffer({ size: Math.max(16, size), usage });
    createdBuffers.push(b);
    return b;
  };
  const upload = (arr: ArrayBufferView, usage = S) => {
    const b = mkBuf(arr.byteLength, usage);
    device.queue.writeBuffer(b, 0, arr.buffer, arr.byteOffset, arr.byteLength);
    return b;
  };

  const hasErrorScope =
    typeof device.pushErrorScope === 'function' && typeof device.popErrorScope === 'function';
  let scopePushed = false;

  try {
    if (hasErrorScope) {
      device.pushErrorScope('validation');
      scopePushed = true;
    }
    const pipes = getFdtdPipelines(device);
    const {
      nx, ny, nz, nCells, strideX, strideY, h, dt, simRate, nSteps,
      dirWeights, cellType, gridToSolid, solidToGrid, nSolid, faceApertureZ,
      sInvMassDt, sKBend, sKShear, sKArch, sDampMassMul, sDampVoigt,
      sNbr6, sDriveWeight, driveNodes, driveShare, micLeftCells, micRightCells,
      boundOuter, boundInner,
    } = grid;

    const pulseLen = Math.max(6, Math.round(6 * (simRate / 24000)));
    const pulseAmp = (1.0e-3 / dt) * (2 / pulseLen);
    const velCoeffAir = dt / (RHO_AIR * h);
    const pCoeffAir = (BULK_AIR * dt) / h;
    const murCoeff = (C_AIR * dt - h) / (C_AIR * dt + h);
    const faceArea = h * h;

    // Pack 96-byte (24 x 4 bytes) uniform buffer
    const paramAb = new ArrayBuffer(96);
    const pu = new Uint32Array(paramAb);
    const pf = new Float32Array(paramAb);
    pu[0] = nx;
    pu[1] = ny;
    pu[2] = nz;
    pu[3] = nCells;
    pu[4] = strideX;
    pu[5] = strideY;
    pu[6] = nSolid;
    pu[7] = boundOuter.length;
    pu[8] = micLeftCells.length;
    pu[9] = micRightCells.length;
    pu[10] = driveNodes.length;
    pu[11] = pulseLen;
    pf[12] = dt;
    pf[13] = velCoeffAir;
    pf[14] = pCoeffAir;
    pf[15] = murCoeff;
    pf[16] = faceArea;
    pf[17] = pulseAmp;
    pf[18] = dirWeights[0];
    pf[19] = dirWeights[2];
    pf[20] = dirWeights[4];
    pf[21] = driveShare;
    pf[22] = 0;
    pf[23] = 0;

    const cellTypeU32 = new Uint32Array(nCells);
    for (let i = 0; i < nCells; i++) cellTypeU32[i] = cellType[i];
    const solidToGridU32 = new Uint32Array(solidToGrid);
    const boundIdxU32 = new Uint32Array(Math.max(1, boundOuter.length) * 2);
    for (let i = 0; i < boundOuter.length; i++) {
      boundIdxU32[2 * i] = boundOuter[i];
      boundIdxU32[2 * i + 1] = boundInner[i];
    }
    const micLeftU32 = new Uint32Array(micLeftCells);
    const micRightU32 = new Uint32Array(micRightCells);
    const driveU32 = new Uint32Array(driveNodes);

    const solidProps = new Float32Array(nSolid * 8);
    for (let s = 0; s < nSolid; s++) {
      const o = 8 * s;
      solidProps[o] = sInvMassDt[s];
      solidProps[o + 1] = sKBend[s];
      solidProps[o + 2] = sKShear[s];
      solidProps[o + 3] = sKArch[s];
      solidProps[o + 4] = sDampMassMul[s];
      solidProps[o + 5] = sDampVoigt[s];
      solidProps[o + 6] = sDriveWeight[s];
      solidProps[o + 7] = 0;
    }

    const bParams = upload(new Uint8Array(paramAb), GPU_USAGE.UNIFORM | GPU_USAGE.COPY_DST);
    const bCellType = upload(cellTypeU32);
    const bGridToSolid = upload(gridToSolid);
    const bSolidToGrid = upload(solidToGridU32);
    const bFaceAperZ = upload(faceApertureZ);
    const bSNbr6 = upload(sNbr6);
    const bSolidProps = upload(solidProps);

    const bSolidState = mkBuf(nSolid * 16);
    const bP = mkBuf(nCells * 4);
    const bAirVel = mkBuf(nCells * 16);

    const bBoundIdx = upload(boundIdxU32);
    const bBoundPrev = mkBuf(Math.max(1, boundOuter.length) * 8);
    const bMicLeftIdx = upload(micLeftU32);
    const bMicRightIdx = upload(micRightU32);
    const bDriveIdx = upload(driveU32);
    const bStepCounter = upload(new Uint32Array([0]));

    const outBytes = nSteps * 16;
    const bOutTraces = mkBuf(outBytes);

    const mkAutoBg = (pipe: GPUComputePipeline, groupIdx: number, entries: [number, GPUBuffer][]) =>
      device.createBindGroup({
        layout: pipe.getBindGroupLayout(groupIdx),
        entries: entries.map(([binding, buffer]) => ({ binding, resource: { buffer } })),
      });

    // Per-pass bind groups matching `layout: 'auto'` (each pass uses <= 7 storage buffers!)
    const bgSave0 = mkAutoBg(pipes.airSaveBoundary, 0, [[0, bParams]]);
    const bgSave1 = mkAutoBg(pipes.airSaveBoundary, 1, [[1, bP]]);
    const bgSave2 = mkAutoBg(pipes.airSaveBoundary, 2, [[0, bBoundIdx], [1, bBoundPrev]]);

    const bgLap0 = mkAutoBg(pipes.solidLaplacian, 0, [[0, bParams], [5, bSNbr6]]);
    const bgLap1 = mkAutoBg(pipes.solidLaplacian, 1, [[0, bSolidState]]);

    const bgVel0 = mkAutoBg(pipes.solidVelStep, 0, [
      [0, bParams], [1, bCellType], [3, bSolidToGrid], [5, bSNbr6], [6, bSolidProps],
    ]);
    const bgVel1 = mkAutoBg(pipes.solidVelStep, 1, [[0, bSolidState], [1, bP]]);
    const bgVel2 = mkAutoBg(pipes.solidVelStep, 2, [[5, bStepCounter]]);

    const bgAdv0 = mkAutoBg(pipes.solidAdvance, 0, [[0, bParams]]);
    const bgAdv1 = mkAutoBg(pipes.solidAdvance, 1, [[0, bSolidState]]);

    const bgAirV0 = mkAutoBg(pipes.airVelocity, 0, [[0, bParams], [1, bCellType], [4, bFaceAperZ]]);
    const bgAirV1 = mkAutoBg(pipes.airVelocity, 1, [[1, bP], [2, bAirVel]]);

    const bgAirP0 = mkAutoBg(pipes.airPressure, 0, [[0, bParams], [1, bCellType], [2, bGridToSolid]]);
    const bgAirP1 = mkAutoBg(pipes.airPressure, 1, [[0, bSolidState], [1, bP], [2, bAirVel]]);

    const bgMur0 = mkAutoBg(pipes.airMurBoundary, 0, [[0, bParams]]);
    const bgMur1 = mkAutoBg(pipes.airMurBoundary, 1, [[1, bP]]);
    const bgMur2 = mkAutoBg(pipes.airMurBoundary, 2, [[0, bBoundIdx], [1, bBoundPrev]]);

    const bgMic0 = mkAutoBg(pipes.micReadout, 0, [[0, bParams]]);
    const bgMic1 = mkAutoBg(pipes.micReadout, 1, [[0, bSolidState], [1, bP]]);
    const bgMic2 = mkAutoBg(pipes.micReadout, 2, [
      [2, bMicLeftIdx], [3, bMicRightIdx], [4, bDriveIdx], [5, bStepCounter], [6, bOutTraces],
    ]);

    const wgBound = Math.ceil(boundOuter.length / FDTD_WORKGROUP);
    const wgSolid = Math.ceil(nSolid / FDTD_WORKGROUP);
    const wgCells = Math.ceil(nCells / FDTD_WORKGROUP);

    // Batch steps into GPU command submissions so the driver stays responsive
    const batchSize = 256;
    for (let start = 0; start < nSteps; start += batchSize) {
      const end = Math.min(nSteps, start + batchSize);
      const enc = device.createCommandEncoder();
      const pass = enc.beginComputePass();

      for (let s = start; s < end; s++) {
        pass.setPipeline(pipes.airSaveBoundary);
        pass.setBindGroup(0, bgSave0);
        pass.setBindGroup(1, bgSave1);
        pass.setBindGroup(2, bgSave2);
        pass.dispatchWorkgroups(wgBound);

        pass.setPipeline(pipes.solidLaplacian);
        pass.setBindGroup(0, bgLap0);
        pass.setBindGroup(1, bgLap1);
        pass.dispatchWorkgroups(wgSolid);

        pass.setPipeline(pipes.solidVelStep);
        pass.setBindGroup(0, bgVel0);
        pass.setBindGroup(1, bgVel1);
        pass.setBindGroup(2, bgVel2);
        pass.dispatchWorkgroups(wgSolid);

        pass.setPipeline(pipes.solidAdvance);
        pass.setBindGroup(0, bgAdv0);
        pass.setBindGroup(1, bgAdv1);
        pass.dispatchWorkgroups(wgSolid);

        pass.setPipeline(pipes.airVelocity);
        pass.setBindGroup(0, bgAirV0);
        pass.setBindGroup(1, bgAirV1);
        pass.dispatchWorkgroups(wgCells);

        pass.setPipeline(pipes.airPressure);
        pass.setBindGroup(0, bgAirP0);
        pass.setBindGroup(1, bgAirP1);
        pass.dispatchWorkgroups(wgCells);

        pass.setPipeline(pipes.airMurBoundary);
        pass.setBindGroup(0, bgMur0);
        pass.setBindGroup(1, bgMur1);
        pass.setBindGroup(2, bgMur2);
        pass.dispatchWorkgroups(wgBound);

        pass.setPipeline(pipes.micReadout);
        pass.setBindGroup(0, bgMic0);
        pass.setBindGroup(1, bgMic1);
        pass.setBindGroup(2, bgMic2);
        pass.dispatchWorkgroups(1);
      }

      pass.end();
      device.queue.submit([enc.finish()]);
    }

    // Readback packed L/R mic traces + bridge velocity once at the end
    const readUsage = GPU_USAGE.COPY_DST | GPU_USAGE.MAP_READ;
    const stOut = mkBuf(outBytes, readUsage);
    const copyEnc = device.createCommandEncoder();
    copyEnc.copyBufferToBuffer(bOutTraces, 0, stOut, 0, outBytes);
    device.queue.submit([copyEnc.finish()]);

    if (scopePushed) {
      scopePushed = false;
      const validationErr = await device.popErrorScope();
      if (validationErr) return null;
    }

    await stOut.mapAsync(GPU_MAP_READ);
    const packed = new Float32Array(stOut.getMappedRange().slice(0));
    stOut.unmap();

    const rawMicLeft = new Float32Array(nSteps);
    const rawMicRight = new Float32Array(nSteps);
    const rawBridgeVel = new Float32Array(nSteps);
    for (let i = 0; i < nSteps; i++) {
      rawMicLeft[i] = packed[4 * i];
      rawMicRight[i] = packed[4 * i + 1];
      rawBridgeVel[i] = packed[4 * i + 2];
    }

    return finalizeStereoIr(grid, rawMicLeft, rawMicRight, rawBridgeVel);
  } catch {
    return null;
  } finally {
    if (scopePushed) {
      void device.popErrorScope().catch(() => {});
    }
    for (const b of createdBuffers) {
      try { b.destroy(); } catch { /* ignore */ }
    }
  }
}

// ---------------------------------------------------------------------------
// 7. Async Cache, Reactive Baking Status & In-Flight Deduplication Dispatcher
// ---------------------------------------------------------------------------

export interface AcousticsIrBakeStatus {
  /** Number of high-res stereo body IR bakes currently in flight. */
  bakingCount: number;
  /** Display label of the body currently being baked (null when idle). */
  activeBodyLabel: string | null;
  /** Display label of the most recently completed body IR bake. */
  lastBodyLabel: string | null;
  /** Wall-clock duration (ms) of the most recently completed bake. */
  lastBakeMs: number | null;
  /** Backend used by the most recently completed bake ('gpu' or 'cpu'). */
  lastBackend: 'gpu' | 'cpu' | null;
  /** Monotonic count of completed high-res stereo IR bakes. */
  completedCount: number;
}

export type AcousticsIrBakeStatusListener = (status: AcousticsIrBakeStatus) => void;
export type HighResBodyIrReadyListener = (signature: string, result: VibroAcousticIRResult) => void;

const highResIrCache = new Map<string, VibroAcousticIRResult>();
const inFlightBakes = new Map<string, Promise<VibroAcousticIRResult | null>>();
const activeBakeLabels = new Map<string, string>();
const bakeStatusListeners = new Set<AcousticsIrBakeStatusListener>();
const readyListeners = new Set<HighResBodyIrReadyListener>();
let highResIrVersion = 0;
let prewarmPendingCount = 0;
let prewarmActiveLabel: string | null = null;
let prewarmSkipCpuFallbackDepth = 0;

let currentBakeStatus: AcousticsIrBakeStatus = Object.freeze({
  bakingCount: 0,
  activeBodyLabel: null,
  lastBodyLabel: null,
  lastBakeMs: null,
  lastBackend: null,
  completedCount: 0,
});

function emitBakeStatus(patch?: Partial<Omit<AcousticsIrBakeStatus, 'bakingCount' | 'activeBodyLabel'>>): void {
  let activeBodyLabel: string | null = null;
  for (const label of activeBakeLabels.values()) {
    activeBodyLabel = label;
  }
  if (!activeBodyLabel && prewarmPendingCount > 0) {
    activeBodyLabel = prewarmActiveLabel;
  }
  const next: AcousticsIrBakeStatus = Object.freeze({
    bakingCount: activeBakeLabels.size + prewarmPendingCount,
    activeBodyLabel,
    lastBodyLabel: patch?.lastBodyLabel !== undefined ? patch.lastBodyLabel : currentBakeStatus.lastBodyLabel,
    lastBakeMs: patch?.lastBakeMs !== undefined ? patch.lastBakeMs : currentBakeStatus.lastBakeMs,
    lastBackend: patch?.lastBackend !== undefined ? patch.lastBackend : currentBakeStatus.lastBackend,
    completedCount: patch?.completedCount !== undefined ? patch.completedCount : currentBakeStatus.completedCount,
  });
  currentBakeStatus = next;
  for (const listener of bakeStatusListeners) {
    try {
      listener(next);
    } catch {
      /* isolate UI/subscriber exceptions */
    }
  }
}

/**
 * Updates the count/label of queued async prewarm bodies so `AcousticBakePill`
 * shows "Baking stereo IR" immediately with zero main-thread pause before the first bake starts.
 */
export function setAcousticPrewarmStatus(pendingCount: number, activeLabel: string | null = null): void {
  const nextCount = Math.max(0, pendingCount | 0);
  const nextLabel = nextCount > 0 ? activeLabel : null;
  if (nextCount === prewarmPendingCount && nextLabel === prewarmActiveLabel) return;
  prewarmPendingCount = nextCount;
  prewarmActiveLabel = nextLabel;
  emitBakeStatus();
}

/**
 * Runs `fn` with a hint to `resolveBestVibroAcousticIR` that when WebGPU is available,
 * it should dispatch the async stereo GPU bake without also blocking the main thread on
 * a throwaway synchronous CPU FDTD fallback.
 */
export function runAcousticPrewarmSlice<T>(fn: () => T): T {
  prewarmSkipCpuFallbackDepth++;
  try {
    return fn();
  } finally {
    prewarmSkipCpuFallbackDepth = Math.max(0, prewarmSkipCpuFallbackDepth - 1);
  }
}

function notifyHighResIrReady(signature: string, result: VibroAcousticIRResult): void {
  for (const listener of readyListeners) {
    try {
      listener(signature, result);
    } catch {
      /* isolate subscriber exceptions */
    }
  }
}

/** Snapshot of current high-res stereo IR baking status (safe for `useSyncExternalStore`). */
export function getAcousticsIrBakeStatus(): AcousticsIrBakeStatus {
  return currentBakeStatus;
}

/** Subscribes to reactive high-res stereo IR baking status transitions (`idle -> baking -> idle`). */
export function subscribeAcousticsIrBakeStatus(listener: AcousticsIrBakeStatusListener): () => void {
  bakeStatusListeners.add(listener);
  return () => {
    bakeStatusListeners.delete(listener);
  };
}

/** Subscribes to completed high-res stereo IR bakes so caches and live convolvers can hot-swap immediately. */
export function subscribeHighResBodyIrReady(listener: HighResBodyIrReadyListener): () => void {
  readyListeners.add(listener);
  return () => {
    readyListeners.delete(listener);
  };
}

/** Monotonic counter bumped whenever a new high-res stereo IR finishes baking. */
export function getHighResBodyIrVersion(): number {
  return highResIrVersion;
}

/** Synchronous cache lookup for a previously baked high-res stereo body IR. */
export function getCachedHighResStereoBodyIr(signature: string): VibroAcousticIRResult | null {
  return highResIrCache.get(signature) ?? null;
}

/** Clears the cached high-res stereo body IRs (useful in tests). */
export function clearHighResStereoBodyIrCache(): void {
  highResIrCache.clear();
  inFlightBakes.clear();
  activeBakeLabels.clear();
  if (!gpuDevice) {
    gpuInitPromise = null;
  }
  highResIrVersion++;
  emitBakeStatus({
    lastBodyLabel: null,
    lastBakeMs: null,
    lastBackend: null,
    completedCount: 0,
  });
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

/**
 * Requests a high-res orthotropic stereo 3D FDTD body IR, deduplicating
 * concurrent in-flight bakes by signature and caching completed results.
 * Uses WebGPU compute shaders when available and falls back seamlessly to the
 * deterministic CPU solver when `navigator.gpu` is absent.
 */
export function requestHighResStereoBodyIr(
  hostNode: SceneNode,
  hostMat: VibroAcousticMaterialSpec,
  bridgeNode?: SceneNode | null,
  bridgeMat?: VibroAcousticMaterialSpec | null,
  drivePointHostLocal?: [number, number, number],
  options?: HighResFdtdBodyIrOptions,
): Promise<VibroAcousticIRResult | null> {
  const sig = computeHighResBodyIrSignature(
    hostNode,
    hostMat,
    bridgeNode,
    bridgeMat,
    drivePointHostLocal,
    options,
  );

  const cached = highResIrCache.get(sig);
  if (cached) {
    highResIrCache.delete(sig);
    highResIrCache.set(sig, cached);
    return Promise.resolve(cached);
  }

  const existing = inFlightBakes.get(sig);
  if (existing) return existing;

  const bodyLabel = (hostNode.name || hostNode.id || 'Body').trim() || 'Body';
  const startedAt = nowMs();
  activeBakeLabels.set(sig, bodyLabel);
  emitBakeStatus();

  let backendUsed: 'gpu' | 'cpu' | null = null;
  let completedResult: VibroAcousticIRResult | null = null;

  const task = (async (): Promise<VibroAcousticIRResult | null> => {
    let result: VibroAcousticIRResult | null = null;
    if (!options?.forceCpu) {
      try {
        result = await bakeHighResStereoBodyIrGpu(
          hostNode,
          hostMat,
          bridgeNode,
          bridgeMat,
          drivePointHostLocal,
          options,
        );
        if (result) backendUsed = 'gpu';
      } catch {
        result = null;
      }
    }
    if (!result) {
      try {
        result = simulateOrthotropicStereoBodyIrCpu(
          hostNode,
          hostMat,
          bridgeNode,
          bridgeMat,
          drivePointHostLocal,
          options,
        );
        if (result) backendUsed = 'cpu';
      } catch {
        result = null;
      }
    }
    completedResult = result;
    if (result) {
      if (highResIrCache.size >= 64) {
        const oldest = highResIrCache.keys().next().value;
        if (oldest !== undefined) highResIrCache.delete(oldest);
      }
      highResIrCache.set(sig, result);
      highResIrVersion++;
      notifyHighResIrReady(sig, result);
    }
    return result;
  })().finally(() => {
    inFlightBakes.delete(sig);
    activeBakeLabels.delete(sig);
    const elapsedMs = Math.max(0, Math.round(nowMs() - startedAt));
    if (completedResult) {
      emitBakeStatus({
        lastBodyLabel: bodyLabel,
        lastBakeMs: elapsedMs,
        lastBackend: backendUsed,
        completedCount: currentBakeStatus.completedCount + 1,
      });
    } else {
      emitBakeStatus();
    }
  });

  inFlightBakes.set(sig, task);
  return task;
}

/**
 * Live audio-path resolver: returns the cached high-res orthotropic stereo
 * WebGPU IR when ready; otherwise kicks off a non-blocking WebGPU bake (in
 * WebGPU-capable browsers) and returns the fast synchronous CPU IR immediately
 * so frame-1 audio starts with zero stall and hot-swaps to stereo once ready!
 */
export function resolveBestVibroAcousticIR(
  hostNode: SceneNode,
  hostMat: VibroAcousticMaterialSpec,
  bridgeNode?: SceneNode | null,
  bridgeMat?: VibroAcousticMaterialSpec | null,
  drivePointHostLocal?: [number, number, number],
): VibroAcousticIRResult | null {
  const sig = computeHighResBodyIrSignature(
    hostNode,
    hostMat,
    bridgeNode,
    bridgeMat,
    drivePointHostLocal,
  );
  const cachedHi = getCachedHighResStereoBodyIr(sig);
  if (cachedHi) return cachedHi;

  if (
    typeof navigator !== 'undefined' &&
    'gpu' in navigator &&
    Boolean((navigator as { gpu?: unknown }).gpu)
  ) {
    void requestHighResStereoBodyIr(
      hostNode,
      hostMat,
      bridgeNode,
      bridgeMat,
      drivePointHostLocal,
    );
    // During prewarm, skip the throwaway synchronous CPU FDTD so the main thread
    // never stalls before the WebGPU "Baking stereo IR" toast paints.
    if (prewarmSkipCpuFallbackDepth > 0) {
      return null;
    }
  }
  return simulate3DVibroAcousticIR(
    hostNode,
    hostMat,
    bridgeNode,
    bridgeMat,
    drivePointHostLocal,
  );
}

/** Returns true if one or more async WebGPU/CPU high-res stereo IR bakes are currently in flight. */
export function hasPendingAcousticsIrBakes(): boolean {
  return inFlightBakes.size > 0;
}

/**
 * Resolves once all currently in-flight high-res stereo body IR bakes complete
 * (including any chained bakes started before the queue drains), bounded by `timeoutMs`.
 */
export async function waitForPendingAcousticsIrBakes(timeoutMs = 8000): Promise<void> {
  if (inFlightBakes.size === 0) return;
  const deadline = nowMs() + Math.max(100, timeoutMs);
  while (inFlightBakes.size > 0) {
    const remaining = deadline - nowMs();
    if (remaining <= 0) break;
    const pending = Array.from(inFlightBakes.values());
    await Promise.race([
      Promise.allSettled(pending),
      new Promise<void>((resolve) => setTimeout(resolve, remaining)),
    ]);
  }
}

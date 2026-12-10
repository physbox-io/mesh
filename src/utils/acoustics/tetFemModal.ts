// ---------------------------------------------------------------------------
// True 3D Tetrahedral Linear Elasticity FEM Modal Eigensolver
// ---------------------------------------------------------------------------
//
// Pure-TypeScript, zero-dependency 3D structural modal solver for arbitrary
// solids (primitives, CSG booleans, hollow bells/bowls, Sculpt meshes):
//
// 1. Adaptive Voxel-to-5-Tet (Kuhn / Freudenthal) Mesh Builder:
//    - Queries `BodyRayScene` via 3 orthogonal ray pencils to build a
//      watertight, face-connected 3D voxel grid, decomposing each voxel into
//      5 conforming linear tetrahedra (alternating parity) and extracting the
//      exterior boundary surface triangles with outward normals and areas.
// 2. 3D Linear Elasticity (CST3D) Assembly:
//    - Exact 4-node tetrahedron stiffness matrix K_e from Lamé parameters
//      (λ, μ) and positive-definite lumped diagonal mass matrix M_e.
//    - Symmetric mass-scaled operator A = M^{-1/2} K M^{-1/2} stored in CSR.
// 3. Generalized Eigensolver with Exact Rigid-Body Deflation:
//    - Projects out the 6 exact 3D rigid-body modes (3 translations + 3
//      rotations about COM, M-orthonormalized).
//    - Extracts the lowest `nModes` elastic eigenpairs via deterministic
//      Block Shift-Invert Krylov (RCM-reordered Skyline Cholesky with PCG
//      fallback) + Rayleigh-Ritz on A, capturing degenerate shell doublets.
// 4. Per-Mode Rayleigh Acoustic Radiation Efficiency & Damping Q_k(ω_k):
//    - Integrates normal modal velocity over boundary triangles (monopole,
//      dipole, quadrupole, and high-frequency baffled Rayleigh radiation).
//    - Combines intrinsic viscoelastic Q_0, high-frequency thermoelastic
//      rolloff, and exact radiation damping Q_rad^{-1}.
// 5. 3D Strike-Position Participation:
//    - Barycentric interpolation inside tetrahedra or on closest boundary
//      triangles for arbitrary 3D impact points and optional strike normals.
// ---------------------------------------------------------------------------

import type { SceneNode } from '../../types/scene';
import {
  buildBodyRayScene,
  castSceneRay,
  getZUpMeshVertices,
  type BodyRayScene,
  type Interval1D,
  type Solid3DSectionAnalysis,
} from '../solidAcoustics3D';

const AIR_DENSITY = 1.225; // kg/m³
const AIR_SPEED = 343.0; // m/s

// ---------------------------------------------------------------------------
// Public Types
// ---------------------------------------------------------------------------

export interface TetFemMaterialSpec {
  /** Young's modulus in GPa (e.g. 200 steel, 110 bronze, 70 aluminum). */
  modulusGPa: number;
  /** Mass density in kg/m³ (e.g. 7850 steel, 8800 bronze, 2700 aluminum). */
  density: number;
  /** Poisson's ratio ν ∈ [0, 0.48] (default 0.30). */
  poissonRatio?: number;
  /** Intrinsic viscoelastic quality factor Q_0 (default 400). */
  qualityQ?: number;
}

export interface VoxelTetMeshOptions {
  /** Target active voxel count (default 220, clamped 40..450). */
  targetVoxels?: number;
  /** Upper limit on active voxels (default 450). */
  maxVoxels?: number;
  /** Minimum cells along any axis (default 2). */
  minAxisCells?: number;
  /** Maximum cells along any axis (default 28). */
  maxAxisCells?: number;
  /** Include non-colliding geoms when building BodyRayScene (default false). */
  includeAllGeoms?: boolean;
}

export interface TetFemModalOptions extends VoxelTetMeshOptions {
  /** Number of lowest elastic modes to extract (default 24, clamped 1..64). */
  nModes?: number;
  /** Bypass LRU cache when true (default false). */
  noCache?: boolean;
}

export interface BoundaryTriangle {
  /** Mesh node indices (v0, v1, v2) ordered CCW when viewed from outside. */
  n0: number;
  n1: number;
  n2: number;
  /** Outward unit normal. */
  nx: number;
  ny: number;
  nz: number;
  /** Triangle area in m². */
  area: number;
  /** Triangle centroid in body-local coordinates (m). */
  cx: number;
  cy: number;
  cz: number;
}

export interface VoxelTetMesh {
  /** Flat node coordinates [x0,y0,z0, x1,y1,z1, ...] in meters (body-local Z-up). */
  nodes: Float64Array;
  nodeCount: number;
  /** Flat tetrahedron vertex indices [a0,b0,c0,d0, ...], positive orientation. */
  tets: Int32Array;
  tetCount: number;
  /** Exterior boundary surface triangles with outward normals and areas. */
  boundaryTris: BoundaryTriangle[];
  /** Total exterior surface area (m²). */
  surfaceAreaM2: number;
  /** Total tetrahedral mesh volume (m³). */
  volumeM3: number;
  /** Active voxel count. */
  voxelCount: number;
  /** Grid dimensions [nx, ny, nz]. */
  gridDims: [number, number, number];
  /** Voxel spacing [dx, dy, dz] in meters. */
  cellSize: [number, number, number];
  /** Tight mesh bounds [x0, x1, y0, y1, z0, z1] in meters. */
  bounds: [number, number, number, number, number, number];
}

export interface TetFemModalResult {
  signature: string;
  mesh: VoxelTetMesh;
  material: Required<TetFemMaterialSpec>;
  /** Extracted elastic eigenfrequencies in Hz, sorted ascending (rigid-body modes deflated). */
  frequenciesHz: number[];
  /** Angular eigenfrequencies ω_k = 2π f_k (rad/s). */
  omegas: number[];
  /** Mass-normalized 3D displacement eigenvectors φ_k (length = 3 * nodeCount each, kg^-0.5). */
  modeShapes: Float64Array[];
  /** Peak nodal displacement magnitude max_i ||φ_k(i)|| for each mode k. */
  modeMaxDisp: number[];
  /** Per-mode Rayleigh acoustic radiation efficiency σ_k. */
  radiationEfficiency: number[];
  /** Per-mode normal-to-total surface modal displacement energy ratio η_⊥,k ∈ [0, 1]. */
  normalEnergyRatio: number[];
  /** Per-mode frequency-dependent quality factor Q_k. */
  qualityFactors: number[];
  /** Per-mode exponential amplitude decay time τ_k = Q_k / (π f_k) in seconds. */
  decayTimesS: number[];
  stats: {
    voxelCount: number;
    tetCount: number;
    nodeCount: number;
    dofCount: number;
    boundaryTriCount: number;
    gridDims: [number, number, number];
    solverMethod: 'skyline_cholesky' | 'pcg';
    solveTimeMs: number;
  };
}

export interface TetModeParticipationResult {
  /** Normalized participation [0..1] for each mode (relative to each mode's peak nodal displacement). */
  weights: number[];
  /** Raw mass-normalized modal displacement |φ_k(x_hit)| (or |φ_k · n|) in kg^-0.5. */
  raw: number[];
  /** Radiated amplitude proxy: raw[k] * sqrt(radiationEfficiency[k]). */
  radiatedWeights: number[];
  /** Closest interpolated 3D point on the tet mesh. */
  snappedPoint: [number, number, number];
}

// ---------------------------------------------------------------------------
// Deterministic PRNG & Geometry Signature
// ---------------------------------------------------------------------------

function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function computeTetNodeSignature(node: SceneNode): string {
  const parts: string[] = [
    node.id,
    String(node.sculptVersion ?? 0),
    node.sculptEdited ? '1' : '0',
    node.csgEnabled === false ? '0' : node.csgEnabled ? '1' : 'u',
  ];
  const visit = (n: SceneNode, prefix: string) => {
    for (const g of n.geoms ?? []) {
      if (g.csgDerived || g.role === 'visual' || g.role === 'acoustic' || g.role === 'collision' || g.type === 'plane') continue;
      const rv = g.type === 'mesh' ? getZUpMeshVertices(g) : (g.renderVertices ?? g.vertices);
      let meshHash = '';
      if (rv && rv.length > 0) {
        const step = Math.max(1, Math.floor(rv.length / 128));
        let acc = (rv.length * 31 + (g.faces?.length ?? 0)) | 0;
        for (let i = 0; i < rv.length; i += step) {
          acc = (Math.imul(acc, 131) + Math.round(rv[i] * 1e5)) | 0;
        }
        meshHash = `${rv.length}:${g.faces?.length ?? 0}:${acc}`;
      }
      parts.push(
        `${prefix}${g.name ?? ''}:${g.type}:${g.csg ?? 'u'}:${(g.size ?? []).join(',')}:${(g.pos ?? []).join(',')}:${(g.quat ?? []).join(',')}:${(g.euler ?? []).join(',')}:${(g.fromto ?? []).join(',')}:${meshHash}`,
      );
    }
    for (const ch of n.children ?? []) {
      if ((ch.joints?.length ?? 0) > 0 || ch.simulation || ch.acousticString || ch.acousticMembrane) continue;
      visit(
        ch,
        `${prefix}${ch.id}/${(ch.pos ?? []).join(',')}/${(ch.quat ?? []).join(',')}/${(ch.euler ?? []).join(',')}/`,
      );
    }
  };
  visit(node, '');
  return parts.join('|');
}

// ---------------------------------------------------------------------------
// 1. Adaptive Voxel-to-5-Tet (Kuhn / Freudenthal) Mesh Builder
// ---------------------------------------------------------------------------

function intervalHitsRange(ivs: Interval1D[], lo: number, hi: number): boolean {
  for (let i = 0; i < ivs.length; i++) {
    if (ivs[i][1] >= lo && ivs[i][0] <= hi) return true;
  }
  return false;
}

function estimateSolidBoundsAndFill(scene: BodyRayScene): {
  bounds: [number, number, number, number, number, number];
  fillFraction: number;
} {
  const [bx0, bx1, by0, by1, bz0, bz1] = scene.bounds;
  const sx = Math.max(1e-5, bx1 - bx0);
  const sy = Math.max(1e-5, by1 - by0);
  const sz = Math.max(1e-5, bz1 - bz0);

  const probeN = 10;
  let minX = Infinity, maxX = -Infinity;
  let minY = Infinity, maxY = -Infinity;
  let minZ = Infinity, maxZ = -Infinity;
  let solidVol = 0;

  // Cast probe rays along Z to tighten Z and estimate volume
  const dpx = sx / probeN;
  const dpy = sy / probeN;
  for (let iy = 0; iy < probeN; iy++) {
    const y = by0 + (iy + 0.5) * dpy;
    for (let ix = 0; ix < probeN; ix++) {
      const x = bx0 + (ix + 0.5) * dpx;
      const ivs = castSceneRay(scene, x, y, bz0 - sz * 0.1, 0, 0, 1);
      for (let k = 0; k < ivs.length; k++) {
        const a = Math.max(bz0, bz0 - sz * 0.1 + ivs[k][0]);
        const b = Math.min(bz1, bz0 - sz * 0.1 + ivs[k][1]);
        if (b > a + 1e-9) {
          solidVol += (b - a) * dpx * dpy;
          if (a < minZ) minZ = a;
          if (b > maxZ) maxZ = b;
          if (x - 0.5 * dpx < minX) minX = Math.max(bx0, x - 0.5 * dpx);
          if (x + 0.5 * dpx > maxX) maxX = Math.min(bx1, x + 0.5 * dpx);
          if (y - 0.5 * dpy < minY) minY = Math.max(by0, y - 0.5 * dpy);
          if (y + 0.5 * dpy > maxY) maxY = Math.min(by1, y + 0.5 * dpy);
        }
      }
    }
  }

  // Refine X and Y bounds with rays along X and Y
  const dpz = sz / probeN;
  for (let iz = 0; iz < probeN; iz++) {
    const z = bz0 + (iz + 0.5) * dpz;
    for (let iy = 0; iy < probeN; iy++) {
      const y = by0 + (iy + 0.5) * dpy;
      const ivs = castSceneRay(scene, bx0 - sx * 0.1, y, z, 1, 0, 0);
      for (let k = 0; k < ivs.length; k++) {
        const a = Math.max(bx0, bx0 - sx * 0.1 + ivs[k][0]);
        const b = Math.min(bx1, bx0 - sx * 0.1 + ivs[k][1]);
        if (b > a + 1e-9) {
          if (a < minX) minX = a;
          if (b > maxX) maxX = b;
        }
      }
    }
    for (let ix = 0; ix < probeN; ix++) {
      const x = bx0 + (ix + 0.5) * dpx;
      const ivs = castSceneRay(scene, x, by0 - sy * 0.1, z, 0, 1, 0);
      for (let k = 0; k < ivs.length; k++) {
        const a = Math.max(by0, by0 - sy * 0.1 + ivs[k][0]);
        const b = Math.min(by1, by0 - sy * 0.1 + ivs[k][1]);
        if (b > a + 1e-9) {
          if (a < minY) minY = a;
          if (b > maxY) maxY = b;
        }
      }
    }
  }

  if (!Number.isFinite(minX) || !Number.isFinite(minY) || !Number.isFinite(minZ)) {
    return { bounds: [bx0, bx1, by0, by1, bz0, bz1], fillFraction: 0.5 };
  }

  const tightX = Math.max(1e-5, maxX - minX);
  const tightY = Math.max(1e-5, maxY - minY);
  const tightZ = Math.max(1e-5, maxZ - minZ);
  const bboxVol = tightX * tightY * tightZ;
  const fillFraction = Math.max(0.08, Math.min(1.0, solidVol / Math.max(1e-12, bboxVol)));
  return {
    bounds: [minX, maxX, minY, maxY, minZ, maxZ],
    fillFraction,
  };
}

function chooseGridDims(
  spans: [number, number, number],
  targetTotalCells: number,
  minAxis: number,
  maxAxis: number,
): [number, number, number] {
  const [sx, sy, sz] = spans;
  const vol = Math.max(1e-12, sx * sy * sz);
  const baseScale = Math.cbrt(Math.max(8, targetTotalCells) / vol);

  const dims: [number, number, number] = [
    Math.max(minAxis, Math.min(maxAxis, Math.round(sx * baseScale))),
    Math.max(minAxis, Math.min(maxAxis, Math.round(sy * baseScale))),
    Math.max(minAxis, Math.min(maxAxis, Math.round(sz * baseScale))),
  ];

  // Preserve exact C4 symmetry on axisymmetric/square cross-sections
  for (let a = 0; a < 3; a++) {
    for (let b = a + 1; b < 3; b++) {
      const hi = Math.max(spans[a], spans[b]);
      const lo = Math.min(spans[a], spans[b]);
      if (hi > 0 && (hi - lo) / hi < 0.025) {
        const avg = Math.max(minAxis, Math.min(maxAxis, Math.round(0.5 * (dims[a] + dims[b]))));
        dims[a] = avg;
        dims[b] = avg;
      }
    }
  }

  // Iteratively rescale non-clamped axes so product approaches targetTotalCells
  for (let iter = 0; iter < 6; iter++) {
    const prod = dims[0] * dims[1] * dims[2];
    const ratio = targetTotalCells / Math.max(1, prod);
    if (ratio >= 0.78 && ratio <= 1.28) break;
    const freeAxes: number[] = [];
    for (let a = 0; a < 3; a++) {
      if ((ratio > 1 && dims[a] < maxAxis) || (ratio < 1 && dims[a] > minAxis)) {
        freeAxes.push(a);
      }
    }
    if (freeAxes.length === 0) break;
    const factor = Math.pow(ratio, 1 / freeAxes.length);
    let changed = false;
    for (const a of freeAxes) {
      const next = Math.max(minAxis, Math.min(maxAxis, Math.round(dims[a] * factor)));
      if (next !== dims[a]) {
        dims[a] = next;
        changed = true;
      }
    }
    if (!changed) break;
  }

  // Re-enforce symmetry if two spans match
  for (let a = 0; a < 3; a++) {
    for (let b = a + 1; b < 3; b++) {
      const hi = Math.max(spans[a], spans[b]);
      const lo = Math.min(spans[a], spans[b]);
      if (hi > 0 && (hi - lo) / hi < 0.025) {
        const avg = Math.max(minAxis, Math.min(maxAxis, Math.round(0.5 * (dims[a] + dims[b]))));
        dims[a] = avg;
        dims[b] = avg;
      }
    }
  }

  return dims;
}

function voxelizeScene(
  scene: BodyRayScene,
  bounds: [number, number, number, number, number, number],
  dims: [number, number, number],
): Uint8Array {
  const [x0, x1, y0, y1, z0, z1] = bounds;
  const [nx, ny, nz] = dims;
  const dx = (x1 - x0) / nx;
  const dy = (y1 - y0) / ny;
  const dz = (z1 - z0) / nz;
  const occ = new Uint8Array(nx * ny * nz);
  const idx = (ix: number, iy: number, iz: number) => (iz * ny + iy) * nx + ix;

  // Use a slightly conservative half-cell window (0.45 * h) so thin walls are
  // never missed between cell centers while solid boundaries stay crisp.
  const padX = dx * 0.45;
  const padY = dy * 0.45;
  const padZ = dz * 0.45;

  // Pencil 1: rays along X
  const ox = x0 - dx;
  for (let iz = 0; iz < nz; iz++) {
    const z = z0 + (iz + 0.5) * dz;
    for (let iy = 0; iy < ny; iy++) {
      const y = y0 + (iy + 0.5) * dy;
      const ivs = castSceneRay(scene, ox, y, z, 1, 0, 0);
      if (ivs.length === 0) continue;
      for (let ix = 0; ix < nx; ix++) {
        const cx = (ix + 1.5) * dx; // relative to ox = x0 - dx
        if (intervalHitsRange(ivs, cx - padX, cx + padX)) {
          occ[idx(ix, iy, iz)] = 1;
        }
      }
    }
  }

  // Pencil 2: rays along Y
  const oy = y0 - dy;
  for (let iz = 0; iz < nz; iz++) {
    const z = z0 + (iz + 0.5) * dz;
    for (let ix = 0; ix < nx; ix++) {
      const x = x0 + (ix + 0.5) * dx;
      const ivs = castSceneRay(scene, x, oy, z, 0, 1, 0);
      if (ivs.length === 0) continue;
      for (let iy = 0; iy < ny; iy++) {
        const cy = (iy + 1.5) * dy;
        if (intervalHitsRange(ivs, cy - padY, cy + padY)) {
          occ[idx(ix, iy, iz)] = 1;
        }
      }
    }
  }

  // Pencil 3: rays along Z
  const oz = z0 - dz;
  for (let iy = 0; iy < ny; iy++) {
    const y = y0 + (iy + 0.5) * dy;
    for (let ix = 0; ix < nx; ix++) {
      const x = x0 + (ix + 0.5) * dx;
      const ivs = castSceneRay(scene, x, y, oz, 0, 0, 1);
      if (ivs.length === 0) continue;
      for (let iz = 0; iz < nz; iz++) {
        const cz = (iz + 1.5) * dz;
        if (intervalHitsRange(ivs, cz - padZ, cz + padZ)) {
          occ[idx(ix, iy, iz)] = 1;
        }
      }
    }
  }

  return occ;
}

/** Retain only the largest 6-connected component so rigid-body deflation has exactly 6 null modes. */
function keepLargestConnectedComponent(occ: Uint8Array, dims: [number, number, number]): number {
  const [nx, ny, nz] = dims;
  const total = nx * ny * nz;
  const labels = new Int32Array(total);
  const queue = new Int32Array(total);
  let bestLabel = 0;
  let bestCount = 0;
  let nextLabel = 1;

  for (let start = 0; start < total; start++) {
    if (occ[start] === 0 || labels[start] !== 0) continue;
    const label = nextLabel++;
    let head = 0;
    let tail = 0;
    labels[start] = label;
    queue[tail++] = start;

    while (head < tail) {
      const cur = queue[head++];
      const ix = cur % nx;
      const rem = (cur - ix) / nx;
      const iy = rem % ny;
      const iz = (rem - iy) / ny;

      if (ix > 0) {
        const n = cur - 1;
        if (occ[n] && labels[n] === 0) { labels[n] = label; queue[tail++] = n; }
      }
      if (ix + 1 < nx) {
        const n = cur + 1;
        if (occ[n] && labels[n] === 0) { labels[n] = label; queue[tail++] = n; }
      }
      if (iy > 0) {
        const n = cur - nx;
        if (occ[n] && labels[n] === 0) { labels[n] = label; queue[tail++] = n; }
      }
      if (iy + 1 < ny) {
        const n = cur + nx;
        if (occ[n] && labels[n] === 0) { labels[n] = label; queue[tail++] = n; }
      }
      if (iz > 0) {
        const n = cur - nx * ny;
        if (occ[n] && labels[n] === 0) { labels[n] = label; queue[tail++] = n; }
      }
      if (iz + 1 < nz) {
        const n = cur + nx * ny;
        if (occ[n] && labels[n] === 0) { labels[n] = label; queue[tail++] = n; }
      }
    }

    if (tail > bestCount) {
      bestCount = tail;
      bestLabel = label;
    }
  }

  for (let i = 0; i < total; i++) {
    occ[i] = labels[i] === bestLabel ? 1 : 0;
  }
  return bestCount;
}

// 5-tet conforming Kuhn/Freudenthal decompositions (positive signed volume)
// Corner bit index: bit0 = x, bit1 = y, bit2 = z -> 0..7
// 0:000, 1:100, 2:010, 3:110, 4:001, 5:101, 6:011, 7:111
const EVEN_TETS: ReadonlyArray<readonly [number, number, number, number]> = [
  [1, 3, 0, 5], // corner 100
  [2, 0, 3, 6], // corner 010
  [4, 0, 6, 5], // corner 001
  [7, 3, 5, 6], // corner 111
  [0, 3, 6, 5], // central tet
];

const ODD_TETS: ReadonlyArray<readonly [number, number, number, number]> = [
  [0, 1, 2, 4], // corner 000
  [3, 2, 1, 7], // corner 110
  [5, 1, 4, 7], // corner 101
  [6, 2, 7, 4], // corner 011
  [1, 2, 4, 7], // central tet
];

// Exterior face triangulation matching the alternating-parity diagonals (CCW outward)
interface FaceSpec {
  dx: number;
  dy: number;
  dz: number;
  evenTris: readonly [readonly [number, number, number], readonly [number, number, number]];
  oddTris: readonly [readonly [number, number, number], readonly [number, number, number]];
}

const VOXEL_FACES: readonly FaceSpec[] = [
  // -X face (normal -1,0,0): corners 0(000), 2(010), 6(011), 4(001). Even diag 0-6, Odd diag 2-4
  { dx: -1, dy: 0, dz: 0, evenTris: [[0, 6, 2], [0, 4, 6]], oddTris: [[0, 4, 2], [2, 4, 6]] },
  // +X face (normal +1,0,0): corners 1(100), 3(110), 7(111), 5(101). Even diag 3-5, Odd diag 1-7
  { dx: 1, dy: 0, dz: 0, evenTris: [[1, 3, 5], [3, 7, 5]], oddTris: [[1, 3, 7], [1, 7, 5]] },
  // -Y face (normal 0,-1,0): corners 0(000), 1(100), 5(101), 4(001). Even diag 0-5, Odd diag 1-4
  { dx: 0, dy: -1, dz: 0, evenTris: [[0, 1, 5], [0, 5, 4]], oddTris: [[0, 1, 4], [1, 5, 4]] },
  // +Y face (normal 0,+1,0): corners 2(010), 3(110), 7(111), 6(011). Even diag 3-6, Odd diag 2-7
  { dx: 0, dy: 1, dz: 0, evenTris: [[2, 6, 3], [3, 6, 7]], oddTris: [[2, 7, 3], [2, 6, 7]] },
  // -Z face (normal 0,0,-1): corners 0(000), 1(100), 3(110), 2(010). Even diag 0-3, Odd diag 1-2
  { dx: 0, dy: 0, dz: -1, evenTris: [[0, 2, 3], [0, 3, 1]], oddTris: [[0, 2, 1], [1, 2, 3]] },
  // +Z face (normal 0,0,+1): corners 4(001), 5(101), 7(111), 6(011). Even diag 5-6, Odd diag 4-7
  { dx: 0, dy: 0, dz: 1, evenTris: [[4, 5, 6], [5, 7, 6]], oddTris: [[4, 5, 7], [4, 7, 6]] },
];

export function buildVoxelTetMesh(
  nodeOrScene: SceneNode | BodyRayScene,
  opts: VoxelTetMeshOptions = {},
): VoxelTetMesh | null {
  const scene =
    'positives' in nodeOrScene
      ? nodeOrScene
      : buildBodyRayScene(nodeOrScene, opts.includeAllGeoms ?? false);
  if (!scene) return null;

  const targetVoxels = Math.max(24, Math.min(450, Math.round(opts.targetVoxels ?? 220)));
  const maxVoxels = Math.max(targetVoxels, Math.min(600, Math.round(opts.maxVoxels ?? 450)));
  const minAxis = Math.max(2, Math.min(8, Math.round(opts.minAxisCells ?? 2)));
  const maxAxis = Math.max(minAxis, Math.min(36, Math.round(opts.maxAxisCells ?? 28)));

  const { bounds, fillFraction } = estimateSolidBoundsAndFill(scene);
  const [x0, x1, y0, y1, z0, z1] = bounds;
  const spans: [number, number, number] = [
    Math.max(1e-5, x1 - x0),
    Math.max(1e-5, y1 - y0),
    Math.max(1e-5, z1 - z0),
  ];

  let targetTotalCells = targetVoxels / fillFraction;
  let dims = chooseGridDims(spans, targetTotalCells, minAxis, maxAxis);
  let occ = voxelizeScene(scene, bounds, dims);
  let activeCount = keepLargestConnectedComponent(occ, dims);

  // One adaptive refinement pass if activeCount is too high or too low
  if (activeCount > maxVoxels || (activeCount > 0 && activeCount < Math.min(36, targetVoxels * 0.35))) {
    const scale = targetVoxels / Math.max(1, activeCount);
    targetTotalCells = dims[0] * dims[1] * dims[2] * scale;
    const nextDims = chooseGridDims(spans, targetTotalCells, minAxis, maxAxis);
    if (nextDims[0] !== dims[0] || nextDims[1] !== dims[1] || nextDims[2] !== dims[2]) {
      const nextOcc = voxelizeScene(scene, bounds, nextDims);
      const nextCount = keepLargestConnectedComponent(nextOcc, nextDims);
      if (nextCount >= 4 && (activeCount > maxVoxels || nextCount <= maxVoxels)) {
        dims = nextDims;
        occ = nextOcc;
        activeCount = nextCount;
      }
    }
  }

  if (activeCount === 0) return null;

  const [nx, ny, nz] = dims;
  const dx = (x1 - x0) / nx;
  const dy = (y1 - y0) / ny;
  const dz = (z1 - z0) / nz;

  // Map active grid corners to compact node indices
  const gxN = nx + 1;
  const gyN = ny + 1;
  const gzN = nz + 1;
  const gridNodeId = new Int32Array(gxN * gyN * gzN).fill(-1);
  const nodeCoords: number[] = [];

  const getOrCreateNode = (ix: number, iy: number, iz: number): number => {
    const key = (iz * gyN + iy) * gxN + ix;
    let id = gridNodeId[key];
    if (id === -1) {
      id = nodeCoords.length / 3;
      gridNodeId[key] = id;
      nodeCoords.push(x0 + ix * dx, y0 + iy * dy, z0 + iz * dz);
    }
    return id;
  };

  const tets = new Int32Array(activeCount * 5 * 4);
  let tetCursor = 0;
  const boundaryTris: BoundaryTriangle[] = [];
  let surfaceAreaM2 = 0;

  const voxIdx = (ix: number, iy: number, iz: number) => (iz * ny + iy) * nx + ix;
  const corners = new Int32Array(8);

  for (let iz = 0; iz < nz; iz++) {
    for (let iy = 0; iy < ny; iy++) {
      for (let ix = 0; ix < nx; ix++) {
        if (!occ[voxIdx(ix, iy, iz)]) continue;

        corners[0] = getOrCreateNode(ix, iy, iz);
        corners[1] = getOrCreateNode(ix + 1, iy, iz);
        corners[2] = getOrCreateNode(ix, iy + 1, iz);
        corners[3] = getOrCreateNode(ix + 1, iy + 1, iz);
        corners[4] = getOrCreateNode(ix, iy, iz + 1);
        corners[5] = getOrCreateNode(ix + 1, iy, iz + 1);
        corners[6] = getOrCreateNode(ix, iy + 1, iz + 1);
        corners[7] = getOrCreateNode(ix + 1, iy + 1, iz + 1);

        const isEven = ((ix + iy + iz) & 1) === 0;
        const tetTable = isEven ? EVEN_TETS : ODD_TETS;
        for (let t = 0; t < 5; t++) {
          const tpl = tetTable[t];
          tets[tetCursor++] = corners[tpl[0]];
          tets[tetCursor++] = corners[tpl[1]];
          tets[tetCursor++] = corners[tpl[2]];
          tets[tetCursor++] = corners[tpl[3]];
        }

        // Emit exterior boundary triangles
        for (let f = 0; f < 6; f++) {
          const face = VOXEL_FACES[f];
          const nix = ix + face.dx;
          const niy = iy + face.dy;
          const niz = iz + face.dz;
          const hasNeighbor =
            nix >= 0 && nix < nx &&
            niy >= 0 && niy < ny &&
            niz >= 0 && niz < nz &&
            occ[voxIdx(nix, niy, niz)] === 1;
          if (hasNeighbor) continue;

          const triPair = isEven ? face.evenTris : face.oddTris;
          const triArea =
            face.dx !== 0 ? 0.5 * dy * dz
              : face.dy !== 0 ? 0.5 * dx * dz
                : 0.5 * dx * dy;

          for (let s = 0; s < 2; s++) {
            const tri = triPair[s];
            const n0 = corners[tri[0]];
            const n1 = corners[tri[1]];
            const n2 = corners[tri[2]];
            const cx = (nodeCoords[3 * n0] + nodeCoords[3 * n1] + nodeCoords[3 * n2]) / 3;
            const cy = (nodeCoords[3 * n0 + 1] + nodeCoords[3 * n1 + 1] + nodeCoords[3 * n2 + 1]) / 3;
            const cz = (nodeCoords[3 * n0 + 2] + nodeCoords[3 * n1 + 2] + nodeCoords[3 * n2 + 2]) / 3;
            boundaryTris.push({
              n0, n1, n2,
              nx: face.dx, ny: face.dy, nz: face.dz,
              area: triArea,
              cx, cy, cz,
            });
            surfaceAreaM2 += triArea;
          }
        }
      }
    }
  }

  const nodes = Float64Array.from(nodeCoords);
  const nodeCount = nodes.length / 3;
  const tetCount = activeCount * 5;
  const volumeM3 = activeCount * dx * dy * dz;

  let mx0 = Infinity, mx1 = -Infinity;
  let my0 = Infinity, my1 = -Infinity;
  let mz0 = Infinity, mz1 = -Infinity;
  for (let i = 0; i < nodeCount; i++) {
    const x = nodes[3 * i];
    const y = nodes[3 * i + 1];
    const z = nodes[3 * i + 2];
    if (x < mx0) mx0 = x; if (x > mx1) mx1 = x;
    if (y < my0) my0 = y; if (y > my1) my1 = y;
    if (z < mz0) mz0 = z; if (z > mz1) mz1 = z;
  }

  return {
    nodes,
    nodeCount,
    tets,
    tetCount,
    boundaryTris,
    surfaceAreaM2,
    volumeM3,
    voxelCount: activeCount,
    gridDims: dims,
    cellSize: [dx, dy, dz],
    bounds: [mx0, mx1, my0, my1, mz0, mz1],
  };
}

// ---------------------------------------------------------------------------
// 2. 3D Linear Elasticity (CST3D) Assembly into Mass-Scaled CSR Matrix
// ---------------------------------------------------------------------------

interface CsrMatrix {
  n: number;
  rowPtr: Int32Array;
  colIdx: Int32Array;
  values: Float64Array;
  diag: Float64Array;
}

interface AssembledElasticSystem {
  /** Mass-scaled symmetric operator A = M^{-1/2} K M^{-1/2} in CSR format. */
  A: CsrMatrix;
  /** Per-node lumped mass (kg), length = nodeCount. */
  nodeMass: Float64Array;
  /** Per-DOF inverse square root mass M^{-1/2}, length = 3 * nodeCount. */
  invSqrtMass: Float64Array;
  /** Node-level adjacency list (sorted neighbor node indices) for RCM ordering. */
  nodeAdj: Int32Array[];
}

function assembleTetElasticity(
  mesh: VoxelTetMesh,
  modulusPa: number,
  density: number,
  poissonRatio: number,
): AssembledElasticSystem {
  const { nodes, nodeCount, tets, tetCount } = mesh;
  const n = nodeCount * 3;
  const nu = Math.max(0.0, Math.min(0.48, poissonRatio));
  const mu = modulusPa / (2 * (1 + nu));
  const lambda = (modulusPa * nu) / ((1 + nu) * (1 - 2 * nu));

  // Build deterministic node-level adjacency sets
  const adjSets: Set<number>[] = Array.from({ length: nodeCount }, () => new Set<number>());
  for (let t = 0; t < tetCount; t++) {
    const base = 4 * t;
    const v0 = tets[base];
    const v1 = tets[base + 1];
    const v2 = tets[base + 2];
    const v3 = tets[base + 3];
    const vs = [v0, v1, v2, v3];
    for (let a = 0; a < 4; a++) {
      const s = adjSets[vs[a]];
      for (let b = 0; b < 4; b++) {
        s.add(vs[b]);
      }
    }
  }

  const nodeAdj: Int32Array[] = new Array(nodeCount);
  const rowPtr = new Int32Array(n + 1);
  let totalNnz = 0;
  for (let i = 0; i < nodeCount; i++) {
    const sorted = Array.from(adjSets[i]).sort((a, b) => a - b);
    nodeAdj[i] = Int32Array.from(sorted);
    const dofRowNnz = sorted.length * 3;
    for (let c = 0; c < 3; c++) {
      rowPtr[3 * i + c] = totalNnz;
      totalNnz += dofRowNnz;
    }
  }
  rowPtr[n] = totalNnz;

  const colIdx = new Int32Array(totalNnz);
  const values = new Float64Array(totalNnz);
  for (let i = 0; i < nodeCount; i++) {
    const nbrs = nodeAdj[i];
    for (let c = 0; c < 3; c++) {
      let ptr = rowPtr[3 * i + c];
      for (let k = 0; k < nbrs.length; k++) {
        const nb = nbrs[k] * 3;
        colIdx[ptr++] = nb;
        colIdx[ptr++] = nb + 1;
        colIdx[ptr++] = nb + 2;
      }
    }
  }

  // Helper to locate (nodeA, nodeB) block offset in CSR row 3*nodeA
  const findNodeBlockOffset = (nodeA: number, nodeB: number): number => {
    const nbrs = nodeAdj[nodeA];
    let lo = 0;
    let hi = nbrs.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const v = nbrs[mid];
      if (v === nodeB) return mid * 3;
      if (v < nodeB) lo = mid + 1;
      else hi = mid - 1;
    }
    return -1;
  };

  const nodeMass = new Float64Array(nodeCount);
  const gradN = new Float64Array(12); // 4 nodes × 3 components
  const tetVerts = new Int32Array(4);

  for (let t = 0; t < tetCount; t++) {
    const base = 4 * t;
    const i0 = tets[base];
    const i1 = tets[base + 1];
    const i2 = tets[base + 2];
    const i3 = tets[base + 3];
    tetVerts[0] = i0; tetVerts[1] = i1; tetVerts[2] = i2; tetVerts[3] = i3;

    const x0 = nodes[3 * i0], y0 = nodes[3 * i0 + 1], z0 = nodes[3 * i0 + 2];
    // J = [x1-x0, x2-x0, x3-x0]
    const j00 = nodes[3 * i1] - x0,     j01 = nodes[3 * i2] - x0,     j02 = nodes[3 * i3] - x0;
    const j10 = nodes[3 * i1 + 1] - y0, j11 = nodes[3 * i2 + 1] - y0, j12 = nodes[3 * i3 + 1] - y0;
    const j20 = nodes[3 * i1 + 2] - z0, j21 = nodes[3 * i2 + 2] - z0, j22 = nodes[3 * i3 + 2] - z0;

    // Cofactors of J
    const c00 = j11 * j22 - j12 * j21;
    const c01 = -(j10 * j22 - j12 * j20);
    const c02 = j10 * j21 - j11 * j20;
    const det = j00 * c00 + j01 * c01 + j02 * c02;
    const vol = Math.abs(det) / 6;
    if (!(vol > 1e-18)) continue;

    const invDet = 1 / det;
    // Rows of J^{-1} are ∇N1^T, ∇N2^T, ∇N3^T
    const g1x = c00 * invDet;
    const g1y = -(j01 * j22 - j02 * j21) * invDet;
    const g1z = (j01 * j12 - j02 * j11) * invDet;

    const g2x = c01 * invDet;
    const g2y = (j00 * j22 - j02 * j20) * invDet;
    const g2z = -(j00 * j12 - j02 * j10) * invDet;

    const g3x = c02 * invDet;
    const g3y = -(j00 * j21 - j01 * j20) * invDet;
    const g3z = (j00 * j11 - j01 * j10) * invDet;

    gradN[0] = -(g1x + g2x + g3x);
    gradN[1] = -(g1y + g2y + g3y);
    gradN[2] = -(g1z + g2z + g3z);
    gradN[3] = g1x; gradN[4] = g1y; gradN[5] = g1z;
    gradN[6] = g2x; gradN[7] = g2y; gradN[8] = g2z;
    gradN[9] = g3x; gradN[10] = g3y; gradN[11] = g3z;

    // Lumped mass contribution
    const qMass = 0.25 * density * vol;
    nodeMass[i0] += qMass;
    nodeMass[i1] += qMass;
    nodeMass[i2] += qMass;
    nodeMass[i3] += qMass;

    // Assemble 3×3 blocks K_ab = vol * [λ ∇N_a ∇N_b^T + μ ∇N_b ∇N_a^T + μ (∇N_a · ∇N_b) I_3]
    for (let a = 0; a < 4; a++) {
      const na = tetVerts[a];
      const gax = gradN[3 * a];
      const gay = gradN[3 * a + 1];
      const gaz = gradN[3 * a + 2];
      const r0 = rowPtr[3 * na];
      const r1 = rowPtr[3 * na + 1];
      const r2 = rowPtr[3 * na + 2];

      for (let b = 0; b < 4; b++) {
        const nb = tetVerts[b];
        const gbx = gradN[3 * b];
        const gby = gradN[3 * b + 1];
        const gbz = gradN[3 * b + 2];
        const dot = gax * gbx + gay * gby + gaz * gbz;
        const off = findNodeBlockOffset(na, nb);

        values[r0 + off]     += vol * ((lambda + mu) * gax * gbx + mu * dot);
        values[r0 + off + 1] += vol * (lambda * gax * gby + mu * gay * gbx);
        values[r0 + off + 2] += vol * (lambda * gax * gbz + mu * gaz * gbx);

        values[r1 + off]     += vol * (lambda * gay * gbx + mu * gax * gby);
        values[r1 + off + 1] += vol * ((lambda + mu) * gay * gby + mu * dot);
        values[r1 + off + 2] += vol * (lambda * gay * gbz + mu * gaz * gby);

        values[r2 + off]     += vol * (lambda * gaz * gbx + mu * gax * gbz);
        values[r2 + off + 1] += vol * (lambda * gaz * gby + mu * gay * gbz);
        values[r2 + off + 2] += vol * ((lambda + mu) * gaz * gbz + mu * dot);
      }
    }
  }

  // Mass-scale A = M^{-1/2} K M^{-1/2} and extract diagonal
  const invSqrtMass = new Float64Array(n);
  for (let i = 0; i < nodeCount; i++) {
    const invS = 1 / Math.sqrt(Math.max(1e-30, nodeMass[i]));
    invSqrtMass[3 * i] = invS;
    invSqrtMass[3 * i + 1] = invS;
    invSqrtMass[3 * i + 2] = invS;
  }

  const diag = new Float64Array(n);
  for (let row = 0; row < n; row++) {
    const sRow = invSqrtMass[row];
    const start = rowPtr[row];
    const end = rowPtr[row + 1];
    for (let k = start; k < end; k++) {
      const col = colIdx[k];
      const v = values[k] * sRow * invSqrtMass[col];
      values[k] = v;
      if (col === row) diag[row] = v;
    }
  }

  return {
    A: { n, rowPtr, colIdx, values, diag },
    nodeMass,
    invSqrtMass,
    nodeAdj,
  };
}

function csrSpMV(A: CsrMatrix, x: Float64Array, out: Float64Array): void {
  const { n, rowPtr, colIdx, values } = A;
  for (let i = 0; i < n; i++) {
    let sum = 0;
    const start = rowPtr[i];
    const end = rowPtr[i + 1];
    for (let k = start; k < end; k++) {
      sum += values[k] * x[colIdx[k]];
    }
    out[i] = sum;
  }
}

// ---------------------------------------------------------------------------
// 3. Exact 3D Rigid-Body Mode Basis & Deflation
// ---------------------------------------------------------------------------

function buildRigidBodyBasis(mesh: VoxelTetMesh, nodeMass: Float64Array): Float64Array[] {
  const { nodes, nodeCount } = mesh;
  const n = nodeCount * 3;

  let totalMass = 0;
  let cmx = 0, cmy = 0, cmz = 0;
  for (let i = 0; i < nodeCount; i++) {
    const m = nodeMass[i];
    totalMass += m;
    cmx += m * nodes[3 * i];
    cmy += m * nodes[3 * i + 1];
    cmz += m * nodes[3 * i + 2];
  }
  const invM = 1 / Math.max(1e-30, totalMass);
  cmx *= invM; cmy *= invM; cmz *= invM;

  const raw: Float64Array[] = Array.from({ length: 6 }, () => new Float64Array(n));
  for (let i = 0; i < nodeCount; i++) {
    const sm = Math.sqrt(Math.max(1e-30, nodeMass[i]));
    const rx = nodes[3 * i] - cmx;
    const ry = nodes[3 * i + 1] - cmy;
    const rz = nodes[3 * i + 2] - cmz;

    // 3 translations
    raw[0][3 * i] = sm;
    raw[1][3 * i + 1] = sm;
    raw[2][3 * i + 2] = sm;

    // 3 rotations about COM
    raw[3][3 * i + 1] = -rz * sm;
    raw[3][3 * i + 2] = ry * sm;

    raw[4][3 * i] = rz * sm;
    raw[4][3 * i + 2] = -rx * sm;

    raw[5][3 * i] = -ry * sm;
    raw[5][3 * i + 1] = rx * sm;
  }

  // Two-pass Modified Gram-Schmidt orthonormalization
  const basis: Float64Array[] = [];
  for (let k = 0; k < 6; k++) {
    const v = raw[k];
    for (let pass = 0; pass < 2; pass++) {
      for (let j = 0; j < basis.length; j++) {
        const bj = basis[j];
        let dot = 0;
        for (let i = 0; i < n; i++) dot += v[i] * bj[i];
        for (let i = 0; i < n; i++) v[i] -= dot * bj[i];
      }
    }
    let normSq = 0;
    for (let i = 0; i < n; i++) normSq += v[i] * v[i];
    if (normSq > 1e-24) {
      const invNorm = 1 / Math.sqrt(normSq);
      for (let i = 0; i < n; i++) v[i] *= invNorm;
      basis.push(v);
    }
  }
  return basis;
}

function projectOutRigidBody(v: Float64Array, R: Float64Array[]): void {
  const n = v.length;
  for (let pass = 0; pass < 2; pass++) {
    for (let j = 0; j < R.length; j++) {
      const rj = R[j];
      let dot = 0;
      for (let i = 0; i < n; i++) dot += v[i] * rj[i];
      for (let i = 0; i < n; i++) v[i] -= dot * rj[i];
    }
  }
}

// ---------------------------------------------------------------------------
// 4. RCM Node Ordering + Skyline Cholesky (with PCG Fallback)
// ---------------------------------------------------------------------------

function computeRcmPermutation(nodeAdj: Int32Array[]): Int32Array {
  const N = nodeAdj.length;
  const visited = new Uint8Array(N);
  const order = new Int32Array(N);
  let cursor = 0;

  // Deterministic pseudo-peripheral start node (min degree, lowest index)
  while (cursor < N) {
    let start = -1;
    let minDeg = Infinity;
    for (let i = 0; i < N; i++) {
      if (!visited[i] && nodeAdj[i].length < minDeg) {
        minDeg = nodeAdj[i].length;
        start = i;
      }
    }
    if (start === -1) break;

    // One BFS pass to find a peripheral node in this component
    const bfsQueue = new Int32Array(N);
    const seen = new Uint8Array(N);
    let head = 0, tail = 0;
    seen[start] = 1;
    bfsQueue[tail++] = start;
    while (head < tail) {
      const u = bfsQueue[head++];
      const nbrs = nodeAdj[u];
      for (let k = 0; k < nbrs.length; k++) {
        const w = nbrs[k];
        if (!seen[w] && !visited[w]) {
          seen[w] = 1;
          bfsQueue[tail++] = w;
        }
      }
    }
    const periph = bfsQueue[tail - 1];

    // Actual Cuthill-McKee BFS from peripheral node
    head = 0;
    tail = 0;
    visited[periph] = 1;
    bfsQueue[tail++] = periph;
    const compStart = cursor;

    while (head < tail) {
      const u = bfsQueue[head++];
      order[cursor++] = u;
      const nbrs = nodeAdj[u];
      const unvisitedNbrs: number[] = [];
      for (let k = 0; k < nbrs.length; k++) {
        const w = nbrs[k];
        if (!visited[w]) {
          visited[w] = 1;
          unvisitedNbrs.push(w);
        }
      }
      unvisitedNbrs.sort((a, b) => nodeAdj[a].length - nodeAdj[b].length || a - b);
      for (let k = 0; k < unvisitedNbrs.length; k++) {
        bfsQueue[tail++] = unvisitedNbrs[k];
      }
    }

    // Reverse component order (Reverse Cuthill-McKee)
    let lo = compStart;
    let hi = cursor - 1;
    while (lo < hi) {
      const tmp = order[lo];
      order[lo] = order[hi];
      order[hi] = tmp;
      lo++;
      hi--;
    }
  }

  return order;
}

interface SkylineCholeskyFactor {
  n: number;
  /** perm[newDof] = oldDof */
  perm: Int32Array;
  /** invPerm[oldDof] = newDof */
  invPerm: Int32Array;
  /** diagPtr[i] is the index in `data` of the diagonal entry L_{i,i}. */
  diagPtr: Int32Array;
  /** firstCol[i] is the first nonzero column in row i of lower triangle L. */
  firstCol: Int32Array;
  /** Lower-triangle row-wise skyline storage of L. */
  data: Float64Array;
}

const MAX_SKYLINE_ENTRIES = 1_600_000;

function tryBuildSkylineCholesky(
  A: CsrMatrix,
  nodeAdj: Int32Array[],
  shift: number,
): SkylineCholeskyFactor | null {
  const n = A.n;
  const nodePerm = computeRcmPermutation(nodeAdj);
  const perm = new Int32Array(n);
  const invPerm = new Int32Array(n);
  for (let newNode = 0; newNode < nodePerm.length; newNode++) {
    const oldNode = nodePerm[newNode];
    for (let c = 0; c < 3; c++) {
      perm[3 * newNode + c] = 3 * oldNode + c;
      invPerm[3 * oldNode + c] = 3 * newNode + c;
    }
  }

  // Compute row-wise lower-triangle envelope (firstCol[i] = min{j <= i : B_{i,j} != 0})
  const firstCol = new Int32Array(n);
  for (let i = 0; i < n; i++) firstCol[i] = i;

  for (let newI = 0; newI < n; newI++) {
    const oldI = perm[newI];
    const start = A.rowPtr[oldI];
    const end = A.rowPtr[oldI + 1];
    let minCol = newI;
    for (let k = start; k < end; k++) {
      const newJ = invPerm[A.colIdx[k]];
      if (newJ < minCol) minCol = newJ;
    }
    firstCol[newI] = minCol;
  }

  const diagPtr = new Int32Array(n);
  let totalEntries = 0;
  for (let i = 0; i < n; i++) {
    totalEntries += i - firstCol[i] + 1;
    diagPtr[i] = totalEntries - 1;
    if (totalEntries > MAX_SKYLINE_ENTRIES) return null;
  }

  const data = new Float64Array(totalEntries);
  for (let newI = 0; newI < n; newI++) {
    const oldI = perm[newI];
    const rowBase = diagPtr[newI] - newI;
    const start = A.rowPtr[oldI];
    const end = A.rowPtr[oldI + 1];
    for (let k = start; k < end; k++) {
      const newJ = invPerm[A.colIdx[k]];
      if (newJ <= newI) {
        data[rowBase + newJ] = A.values[k];
      }
    }
    data[diagPtr[newI]] += shift;
  }

  // In-place row-wise Cholesky factorization L L^T = B
  for (let i = 0; i < n; i++) {
    const fi = firstCol[i];
    const rowBaseI = diagPtr[i] - i;
    for (let j = fi; j < i; j++) {
      const fj = firstCol[j];
      const kStart = fi > fj ? fi : fj;
      const rowBaseJ = diagPtr[j] - j;
      let sum = data[rowBaseI + j];
      for (let k = kStart; k < j; k++) {
        sum -= data[rowBaseI + k] * data[rowBaseJ + k];
      }
      data[rowBaseI + j] = sum / data[diagPtr[j]];
    }
    let diagSum = data[diagPtr[i]];
    for (let k = fi; k < i; k++) {
      const v = data[rowBaseI + k];
      diagSum -= v * v;
    }
    if (!(diagSum > 1e-30)) return null;
    data[diagPtr[i]] = Math.sqrt(diagSum);
  }

  return { n, perm, invPerm, diagPtr, firstCol, data };
}

function solveSkylineCholesky(
  factor: SkylineCholeskyFactor,
  rhs: Float64Array,
  out: Float64Array,
  work: Float64Array,
): void {
  const { n, perm, diagPtr, firstCol, data } = factor;
  // Permute RHS into work
  for (let i = 0; i < n; i++) {
    work[i] = rhs[perm[i]];
  }
  // Forward substitution: L y = work
  for (let i = 0; i < n; i++) {
    const fi = firstCol[i];
    const rowBase = diagPtr[i] - i;
    let sum = work[i];
    for (let j = fi; j < i; j++) {
      sum -= data[rowBase + j] * work[j];
    }
    work[i] = sum / data[diagPtr[i]];
  }
  // Backward substitution: L^T x = y
  for (let i = n - 1; i >= 0; i--) {
    const xi = work[i] / data[diagPtr[i]];
    work[i] = xi;
    const fi = firstCol[i];
    const rowBase = diagPtr[i] - i;
    for (let j = fi; j < i; j++) {
      work[j] -= data[rowBase + j] * xi;
    }
  }
  // Unpermute into out
  for (let i = 0; i < n; i++) {
    out[perm[i]] = work[i];
  }
}

function solveShiftedPcg(
  A: CsrMatrix,
  shift: number,
  rhs: Float64Array,
  out: Float64Array,
  rigidBasis?: Float64Array[],
  maxIter = 400,
  tol = 1e-7,
): void {
  const n = A.n;
  const r = new Float64Array(n);
  const z = new Float64Array(n);
  const p = new Float64Array(n);
  const Ap = new Float64Array(n);
  const invDiag = new Float64Array(n);

  let rhsNormSq = 0;
  for (let i = 0; i < n; i++) {
    out[i] = 0;
    r[i] = rhs[i];
    rhsNormSq += rhs[i] * rhs[i];
    invDiag[i] = 1 / Math.max(1e-30, A.diag[i] + shift);
    z[i] = invDiag[i] * r[i];
  }
  if (rigidBasis && rigidBasis.length > 0) {
    projectOutRigidBody(z, rigidBasis);
  }
  for (let i = 0; i < n; i++) {
    p[i] = z[i];
  }
  if (rhsNormSq <= 1e-30) return;

  let rz = 0;
  for (let i = 0; i < n; i++) rz += r[i] * z[i];
  const tolSq = tol * tol * rhsNormSq;

  for (let iter = 0; iter < maxIter; iter++) {
    csrSpMV(A, p, Ap);
    let pAp = 0;
    for (let i = 0; i < n; i++) {
      const v = Ap[i] + shift * p[i];
      Ap[i] = v;
      pAp += p[i] * v;
    }
    if (pAp <= 1e-30) break;
    const alpha = rz / pAp;
    let rNormSq = 0;
    for (let i = 0; i < n; i++) {
      out[i] += alpha * p[i];
      r[i] -= alpha * Ap[i];
      rNormSq += r[i] * r[i];
    }
    if (rNormSq <= tolSq) break;

    for (let i = 0; i < n; i++) {
      z[i] = invDiag[i] * r[i];
    }
    if (rigidBasis && rigidBasis.length > 0) {
      projectOutRigidBody(z, rigidBasis);
    }
    let rzNew = 0;
    for (let i = 0; i < n; i++) {
      rzNew += r[i] * z[i];
    }
    const beta = rzNew / Math.max(1e-30, rz);
    for (let i = 0; i < n; i++) {
      p[i] = z[i] + beta * p[i];
    }
    rz = rzNew;
  }
}

// ---------------------------------------------------------------------------
// 5. Dense Symmetric Jacobi Eigensolver (for small m × m Rayleigh-Ritz matrix)
// ---------------------------------------------------------------------------

function jacobiSymmetricEigen(
  M: Float64Array,
  m: number,
): { eigenvalues: Float64Array; eigenvectors: Float64Array } {
  const A = new Float64Array(M);
  const V = new Float64Array(m * m);
  for (let i = 0; i < m; i++) V[i * m + i] = 1;

  const maxSweeps = 50;
  for (let sweep = 0; sweep < maxSweeps; sweep++) {
    let maxOff = 0;
    let maxDiag = 0;
    for (let p = 0; p < m; p++) {
      const appAbs = Math.abs(A[p * m + p]);
      if (appAbs > maxDiag) maxDiag = appAbs;
      for (let q = p + 1; q < m; q++) {
        const apq = Math.abs(A[p * m + q]);
        if (apq > maxOff) maxOff = apq;
      }
    }
    if (maxOff <= 1e-12 * Math.max(1e-30, maxDiag)) break;

    for (let p = 0; p < m - 1; p++) {
      for (let q = p + 1; q < m; q++) {
        const apq = A[p * m + q];
        if (Math.abs(apq) <= 1e-15 * maxOff) continue;
        const app = A[p * m + p];
        const aqq = A[q * m + q];
        const tau = (aqq - app) / (2 * apq);
        const t = tau >= 0
          ? 1 / (tau + Math.sqrt(1 + tau * tau))
          : -1 / (-tau + Math.sqrt(1 + tau * tau));
        const c = 1 / Math.sqrt(1 + t * t);
        const s = t * c;

        A[p * m + p] = app - t * apq;
        A[q * m + q] = aqq + t * apq;
        A[p * m + q] = 0;
        A[q * m + p] = 0;

        for (let r = 0; r < m; r++) {
          if (r === p || r === q) continue;
          const arp = A[r * m + p];
          const arq = A[r * m + q];
          const np = c * arp - s * arq;
          const nq = s * arp + c * arq;
          A[r * m + p] = np;
          A[p * m + r] = np;
          A[r * m + q] = nq;
          A[q * m + r] = nq;
        }

        for (let r = 0; r < m; r++) {
          const vrp = V[r * m + p];
          const vrq = V[r * m + q];
          V[r * m + p] = c * vrp - s * vrq;
          V[r * m + q] = s * vrp + c * vrq;
        }
      }
    }
  }

  const eigenvalues = new Float64Array(m);
  for (let i = 0; i < m; i++) eigenvalues[i] = A[i * m + i];
  return { eigenvalues, eigenvectors: V };
}

// ---------------------------------------------------------------------------
// 6. Block Shift-Invert Krylov + Rayleigh-Ritz Eigensolver
// ---------------------------------------------------------------------------

function solveLowestElasticModes(
  A: CsrMatrix,
  nodeAdj: Int32Array[],
  rigidBasis: Float64Array[],
  nModes: number,
): {
  eigenvalues: number[];
  eigenvectors: Float64Array[];
  solverMethod: 'skyline_cholesky' | 'pcg';
} {
  const n = A.n;
  const maxElastic = Math.max(0, n - rigidBasis.length);
  const wantModes = Math.min(nModes, maxElastic);
  if (wantModes <= 0) {
    return { eigenvalues: [], eigenvectors: [], solverMethod: 'skyline_cholesky' };
  }

  let diagSum = 0;
  for (let i = 0; i < n; i++) diagSum += A.diag[i];
  const meanDiag = diagSum / Math.max(1, n);
  const shift = Math.max(1e-12, 1e-8 * meanDiag);

  const skyline = tryBuildSkylineCholesky(A, nodeAdj, shift);
  const solverMethod: 'skyline_cholesky' | 'pcg' = skyline ? 'skyline_cholesky' : 'pcg';
  const work = new Float64Array(n);

  const applyShiftInvert = (rhs: Float64Array, out: Float64Array) => {
    if (skyline) {
      solveSkylineCholesky(skyline, rhs, out, work);
    } else {
      solveShiftedPcg(A, shift, rhs, out, rigidBasis);
    }
    projectOutRigidBody(out, rigidBasis);
  };

  // Block size 4 captures exact degenerate doublets & triplets (e.g. bell (2,0) modes)
  const blockSize = Math.min(4, maxElastic);
  const targetBasis = Math.min(maxElastic, Math.max(wantModes + 24, Math.min(wantModes * 2 + 12, 84)));
  const nBlocks = Math.max(2, Math.ceil(targetBasis / blockSize));
  const basis: Float64Array[] = [];
  const rng = createSeededRng(0x5a17f3c9);

  const orthonormalizeAndPush = (v: Float64Array): boolean => {
    projectOutRigidBody(v, rigidBasis);
    for (let pass = 0; pass < 2; pass++) {
      for (let j = 0; j < basis.length; j++) {
        const bj = basis[j];
        let dot = 0;
        for (let i = 0; i < n; i++) dot += v[i] * bj[i];
        for (let i = 0; i < n; i++) v[i] -= dot * bj[i];
      }
    }
    let normSq = 0;
    for (let i = 0; i < n; i++) normSq += v[i] * v[i];
    if (normSq <= 1e-22) return false;
    const invNorm = 1 / Math.sqrt(normSq);
    for (let i = 0; i < n; i++) v[i] *= invNorm;
    basis.push(v);
    return true;
  };

  const makeRandomElasticVec = (): Float64Array => {
    const v = new Float64Array(n);
    for (let i = 0; i < n; i++) v[i] = rng() * 2 - 1;
    return v;
  };

  // Seed initial block Q_0 (filtered once through B^{-1} so Q_0 starts rich in low modes!)
  for (let b = 0; b < blockSize && basis.length < targetBasis; b++) {
    const seed = makeRandomElasticVec();
    projectOutRigidBody(seed, rigidBasis);
    const filtered = new Float64Array(n);
    applyShiftInvert(seed, filtered);
    if (!orthonormalizeAndPush(filtered)) {
      orthonormalizeAndPush(makeRandomElasticVec());
    }
  }

  // Expand block Krylov subspace: Q_{k+1} = orth(P B^{-1} Q_k)
  let prevStart = 0;
  for (let step = 1; step < nBlocks && basis.length < targetBasis; step++) {
    const prevEnd = basis.length;
    if (prevEnd <= prevStart) break;
    for (let j = prevStart; j < prevEnd && basis.length < targetBasis; j++) {
      const next = new Float64Array(n);
      applyShiftInvert(basis[j], next);
      if (!orthonormalizeAndPush(next)) {
        // Deflated direction: inject a fresh orthogonal seeded vector
        const fresh = makeRandomElasticVec();
        applyShiftInvert(fresh, next);
        orthonormalizeAndPush(next);
      }
    }
    prevStart = prevEnd;
  }

  const m = basis.length;
  if (m === 0) {
    return { eigenvalues: [], eigenvectors: [], solverMethod };
  }

  // Form exact Rayleigh-Ritz matrix G = Q^T A Q (m × m symmetric)
  const AQ: Float64Array[] = new Array(m);
  for (let j = 0; j < m; j++) {
    const col = new Float64Array(n);
    csrSpMV(A, basis[j], col);
    AQ[j] = col;
  }

  const G = new Float64Array(m * m);
  for (let i = 0; i < m; i++) {
    const qi = basis[i];
    for (let j = i; j < m; j++) {
      const aqj = AQ[j];
      let dot = 0;
      for (let k = 0; k < n; k++) dot += qi[k] * aqj[k];
      G[i * m + j] = dot;
      G[j * m + i] = dot;
    }
  }

  const { eigenvalues: ritzVals, eigenvectors: ritzVecs } = jacobiSymmetricEigen(G, m);

  // Sort eigenpairs ascending and filter any residual numerical near-zero modes
  const order = Array.from({ length: m }, (_, i) => i).sort((a, b) => ritzVals[a] - ritzVals[b]);
  const eigenvalues: number[] = [];
  const eigenvectors: Float64Array[] = [];

  // Threshold well below any real elastic mode (rigid-body modes are already projected out)
  const zeroTol = Math.max(1e-10, 1e-12 * meanDiag);

  for (let idx = 0; idx < order.length && eigenvalues.length < wantModes; idx++) {
    const k = order[idx];
    const lam = ritzVals[k];
    if (!(lam > zeroTol)) continue;

    const y = new Float64Array(n);
    for (let j = 0; j < m; j++) {
      const coeff = ritzVecs[j * m + k];
      if (coeff === 0) continue;
      const qj = basis[j];
      for (let i = 0; i < n; i++) y[i] += coeff * qj[i];
    }
    projectOutRigidBody(y, rigidBasis);
    let normSq = 0;
    for (let i = 0; i < n; i++) normSq += y[i] * y[i];
    const invNorm = 1 / Math.sqrt(Math.max(1e-30, normSq));
    for (let i = 0; i < n; i++) y[i] *= invNorm;

    eigenvalues.push(lam);
    eigenvectors.push(y);
  }

  return { eigenvalues, eigenvectors, solverMethod };
}

// ---------------------------------------------------------------------------
// 7. Per-Mode Rayleigh Acoustic Radiation Efficiency & Damping Q_k(ω_k)
// ---------------------------------------------------------------------------

function computeRadiationAndDamping(
  mesh: VoxelTetMesh,
  omegas: number[],
  modeShapes: Float64Array[],
  qualityQ0: number,
): {
  radiationEfficiency: number[];
  normalEnergyRatio: number[];
  qualityFactors: number[];
  decayTimesS: number[];
} {
  const { boundaryTris, surfaceAreaM2, bounds } = mesh;
  const nModes = omegas.length;
  const radiationEfficiency: number[] = new Array(nModes);
  const normalEnergyRatio: number[] = new Array(nModes);
  const qualityFactors: number[] = new Array(nModes);
  const decayTimesS: number[] = new Array(nModes);

  const cx0 = 0.5 * (bounds[0] + bounds[1]);
  const cy0 = 0.5 * (bounds[2] + bounds[3]);
  const cz0 = 0.5 * (bounds[4] + bounds[5]);
  const aEq = Math.sqrt(Math.max(1e-10, surfaceAreaM2) / (4 * Math.PI));
  const invAeqSq = 1 / Math.max(1e-10, aEq * aEq);
  const invS = 1 / Math.max(1e-12, surfaceAreaM2);
  const q0 = Math.max(2, qualityQ0);

  for (let m = 0; m < nModes; m++) {
    const omega = omegas[m];
    const freq = omega / (2 * Math.PI);
    const phi = modeShapes[m];

    let sumAw2 = 0;
    let sumAphi2 = 0;
    let monoQ = 0;
    let dipX = 0, dipY = 0, dipZ = 0;
    let qxx = 0, qyy = 0, qzz = 0, qxy = 0, qyz = 0, qzx = 0;

    for (let t = 0; t < boundaryTris.length; t++) {
      const tri = boundaryTris[t];
      const i0 = tri.n0 * 3;
      const i1 = tri.n1 * 3;
      const i2 = tri.n2 * 3;
      const ux = (phi[i0] + phi[i1] + phi[i2]) / 3;
      const uy = (phi[i0 + 1] + phi[i1 + 1] + phi[i2 + 1]) / 3;
      const uz = (phi[i0 + 2] + phi[i1 + 2] + phi[i2 + 2]) / 3;

      const wn = ux * tri.nx + uy * tri.ny + uz * tri.nz;
      const aw = tri.area * wn;
      sumAw2 += tri.area * wn * wn;
      sumAphi2 += tri.area * (ux * ux + uy * uy + uz * uz);
      monoQ += aw;

      const rx = tri.cx - cx0;
      const ry = tri.cy - cy0;
      const rz = tri.cz - cz0;
      dipX += aw * rx;
      dipY += aw * ry;
      dipZ += aw * rz;

      const r2 = rx * rx + ry * ry + rz * rz;
      const r2third = r2 / 3;
      qxx += aw * (rx * rx - r2third);
      qyy += aw * (ry * ry - r2third);
      qzz += aw * (rz * rz - r2third);
      qxy += aw * (rx * ry);
      qyz += aw * (ry * rz);
      qzx += aw * (rz * rx);
    }

    const normalRatio = sumAphi2 > 1e-30 ? Math.min(1, sumAw2 / sumAphi2) : 0;
    normalEnergyRatio[m] = normalRatio;

    const ka = (omega / AIR_SPEED) * aEq;
    const ka2 = ka * ka;
    const ka4 = ka2 * ka2;
    const ka6 = ka4 * ka2;

    const denomNorm = Math.max(1e-30, surfaceAreaM2 * sumAw2);
    const monoFrac = Math.min(1, (monoQ * monoQ) / denomNorm);
    const dipSq = dipX * dipX + dipY * dipY + dipZ * dipZ;
    const dipFrac = Math.min(1, (dipSq * invAeqSq) / denomNorm);
    const quadFrobSq = qxx * qxx + qyy * qyy + qzz * qzz + 2 * (qxy * qxy + qyz * qyz + qzx * qzx);
    const quadFrac = Math.min(1, (quadFrobSq * invAeqSq * invAeqSq) / denomNorm);

    const sigMono = (ka2 / (1 + ka2)) * monoFrac;
    const sigDip = (ka4 / (4 + ka4)) * dipFrac;
    const sigQuad = (ka6 / (36 + ka6)) * quadFrac;
    // High-frequency baffled Rayleigh limit (above coincidence, σ → 1)
    const sigHf = (ka4 / (25 + ka4)) * Math.max(0.05, 1 - monoFrac - dipFrac);

    const sigma = normalRatio * Math.min(1.5, sigMono + sigDip + sigQuad + sigHf);
    radiationEfficiency[m] = sigma;

    // Frequency-dependent damping: intrinsic + thermoelastic HF rolloff + acoustic radiation loss
    const invQInt = 1 / q0;
    const invQThermo = invQInt * 0.25 * Math.pow(Math.max(1, freq) / 2000, 0.7);
    const meanSqNormal = sumAw2 * invS;
    const invQRad =
      omega > 1e-6
        ? (AIR_DENSITY * AIR_SPEED * surfaceAreaM2 * sigma * meanSqNormal) / omega
        : 0;

    const qMode = Math.max(2, Math.min(q0, 1 / (invQInt + invQThermo + invQRad)));
    qualityFactors[m] = qMode;
    decayTimesS[m] = freq > 1e-6 ? qMode / (Math.PI * freq) : 0;
  }

  return { radiationEfficiency, normalEnergyRatio, qualityFactors, decayTimesS };
}

// ---------------------------------------------------------------------------
// 8. 3D Strike-Position Participation
// ---------------------------------------------------------------------------

function closestPointOnTriangleBary(
  px: number, py: number, pz: number,
  ax: number, ay: number, az: number,
  bx: number, by: number, bz: number,
  cx: number, cy: number, cz: number,
): { distSq: number; w0: number; w1: number; w2: number; qx: number; qy: number; qz: number } {
  const abx = bx - ax, aby = by - ay, abz = bz - az;
  const acx = cx - ax, acy = cy - ay, acz = cz - az;
  const apx = px - ax, apy = py - ay, apz = pz - az;

  const d1 = abx * apx + aby * apy + abz * apz;
  const d2 = acx * apx + acy * apy + acz * apz;
  if (d1 <= 0 && d2 <= 0) {
    return { distSq: apx * apx + apy * apy + apz * apz, w0: 1, w1: 0, w2: 0, qx: ax, qy: ay, qz: az };
  }

  const bpx = px - bx, bpy = py - by, bpz = pz - bz;
  const d3 = abx * bpx + aby * bpy + abz * bpz;
  const d4 = acx * bpx + acy * bpy + acz * bpz;
  if (d3 >= 0 && d4 <= d3) {
    return { distSq: bpx * bpx + bpy * bpy + bpz * bpz, w0: 0, w1: 1, w2: 0, qx: bx, qy: by, qz: bz };
  }

  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    const v = d1 / (d1 - d3);
    const qx = ax + v * abx, qy = ay + v * aby, qz = az + v * abz;
    const dx = px - qx, dy = py - qy, dz = pz - qz;
    return { distSq: dx * dx + dy * dy + dz * dz, w0: 1 - v, w1: v, w2: 0, qx, qy, qz };
  }

  const cpx = px - cx, cpy = py - cy, cpz = pz - cz;
  const d5 = abx * cpx + aby * cpy + abz * cpz;
  const d6 = acx * cpx + acy * cpy + acz * cpz;
  if (d6 >= 0 && d5 <= d6) {
    return { distSq: cpx * cpx + cpy * cpy + cpz * cpz, w0: 0, w1: 0, w2: 1, qx: cx, qy: cy, qz: cz };
  }

  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    const w = d2 / (d2 - d6);
    const qx = ax + w * acx, qy = ay + w * acy, qz = az + w * acz;
    const dx = px - qx, dy = py - qy, dz = pz - qz;
    return { distSq: dx * dx + dy * dy + dz * dz, w0: 1 - w, w1: 0, w2: w, qx, qy, qz };
  }

  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const w = (d4 - d3) / ((d4 - d3) + (d5 - d6));
    const qx = bx + w * (cx - bx), qy = by + w * (cy - by), qz = bz + w * (cz - bz);
    const dx = px - qx, dy = py - qy, dz = pz - qz;
    return { distSq: dx * dx + dy * dy + dz * dz, w0: 0, w1: 1 - w, w2: w, qx, qy, qz };
  }

  const denom = 1 / (va + vb + vc);
  const v = vb * denom;
  const w = vc * denom;
  const u = 1 - v - w;
  const qx = ax + abx * v + acx * w;
  const qy = ay + aby * v + acy * w;
  const qz = az + abz * v + acz * w;
  const dx = px - qx, dy = py - qy, dz = pz - qz;
  return { distSq: dx * dx + dy * dy + dz * dz, w0: u, w1: v, w2: w, qx, qy, qz };
}

export function evaluate3DTetModeParticipation(
  result: TetFemModalResult,
  localPoint: [number, number, number],
  strikeNormal?: [number, number, number],
): TetModeParticipationResult {
  const { mesh, modeShapes, modeMaxDisp, radiationEfficiency } = result;
  const { nodes, boundaryTris } = mesh;
  const nModes = modeShapes.length;
  const [px, py, pz] = localPoint;

  let hasNormal = false;
  let snx = 0, sny = 0, snz = 0;
  if (strikeNormal) {
    const nLen = Math.hypot(strikeNormal[0], strikeNormal[1], strikeNormal[2]);
    if (nLen > 1e-12) {
      hasNormal = true;
      snx = strikeNormal[0] / nLen;
      sny = strikeNormal[1] / nLen;
      snz = strikeNormal[2] / nLen;
    }
  }

  // Project onto the closest exterior boundary triangle (exact barycentric weights)
  let bestDistSq = Infinity;
  let bestN0 = 0, bestN1 = 0, bestN2 = 0;
  let bw0 = 1, bw1 = 0, bw2 = 0;
  let sx = px, sy = py, sz = pz;

  for (let t = 0; t < boundaryTris.length; t++) {
    const tri = boundaryTris[t];
    const i0 = tri.n0 * 3;
    const i1 = tri.n1 * 3;
    const i2 = tri.n2 * 3;
    const hit = closestPointOnTriangleBary(
      px, py, pz,
      nodes[i0], nodes[i0 + 1], nodes[i0 + 2],
      nodes[i1], nodes[i1 + 1], nodes[i1 + 2],
      nodes[i2], nodes[i2 + 1], nodes[i2 + 2],
    );
    if (hit.distSq < bestDistSq) {
      bestDistSq = hit.distSq;
      bestN0 = tri.n0;
      bestN1 = tri.n1;
      bestN2 = tri.n2;
      bw0 = hit.w0;
      bw1 = hit.w1;
      bw2 = hit.w2;
      sx = hit.qx;
      sy = hit.qy;
      sz = hit.qz;
      if (bestDistSq <= 1e-16) break;
    }
  }

  const weights: number[] = new Array(nModes);
  const raw: number[] = new Array(nModes);
  const radiatedWeights: number[] = new Array(nModes);

  const i0 = bestN0 * 3;
  const i1 = bestN1 * 3;
  const i2 = bestN2 * 3;

  for (let m = 0; m < nModes; m++) {
    const phi = modeShapes[m];
    const ux = bw0 * phi[i0] + bw1 * phi[i1] + bw2 * phi[i2];
    const uy = bw0 * phi[i0 + 1] + bw1 * phi[i1 + 1] + bw2 * phi[i2 + 1];
    const uz = bw0 * phi[i0 + 2] + bw1 * phi[i1 + 2] + bw2 * phi[i2 + 2];

    const disp = hasNormal
      ? Math.abs(ux * snx + uy * sny + uz * snz)
      : Math.hypot(ux, uy, uz);

    raw[m] = disp;
    const peak = modeMaxDisp[m];
    weights[m] = peak > 1e-30 ? Math.min(1, disp / peak) : 0;
    radiatedWeights[m] = disp * Math.sqrt(Math.max(0, radiationEfficiency[m]));
  }

  return {
    weights,
    raw,
    radiatedWeights,
    snappedPoint: [sx, sy, sz],
  };
}

// ---------------------------------------------------------------------------
// 9. High-Level Cached Entry Point
// ---------------------------------------------------------------------------

export type TetFemEligibilityReason =
  | 'hollow_shell'
  | 'sculpt_mesh'
  | 'asymmetric_plate'
  | 'csg_casting'
  | 'multi_geom_solid'
  | 'ineligible';

export interface TetFemEligibility {
  eligible: boolean;
  reason: TetFemEligibilityReason;
  targetVoxels: number;
  maxVoxels: number;
  nModes: number;
}

const MAX_CACHE_ENTRIES = 48;
const tetModalCache = new Map<string, TetFemModalResult>();
let tetFemCacheVersion = 0;

/** Monotonic version counter bumped whenever the Tet-FEM modal cache updates or clears. */
export function getTetFemCacheVersion(): number {
  return tetFemCacheVersion;
}

export function clearTetFemModalCache(): void {
  tetModalCache.clear();
  tetFemCacheVersion++;
}

/** Deterministic cache key for a (node geometry, material, solver options) tuple. */
export function computeTetFemCacheKey(
  node: SceneNode,
  material: TetFemMaterialSpec,
  opts: TetFemModalOptions = {},
): string {
  const nModes = Math.max(1, Math.min(64, Math.round(opts.nModes ?? 24)));
  const modulusGPa = Math.max(1e-4, material.modulusGPa);
  const density = Math.max(1, material.density);
  const poissonRatio = Math.max(0, Math.min(0.48, material.poissonRatio ?? 0.3));
  const qualityQ = Math.max(2, material.qualityQ ?? 400);
  const geomSig = computeTetNodeSignature(node);
  return `${geomSig}|E=${modulusGPa}|rho=${density}|nu=${poissonRatio}|Q=${qualityQ}|m=${nModes}|tv=${opts.targetVoxels ?? 220}|mv=${opts.maxVoxels ?? 450}|minA=${opts.minAxisCells ?? 2}|maxA=${opts.maxAxisCells ?? 28}|all=${opts.includeAllGeoms ? 1 : 0}`;
}

/** Synchronous LRU lookup in the 3D Tet-FEM modal cache. */
export function getCachedTetFemModes(cacheKey: string): TetFemModalResult | null {
  const cached = tetModalCache.get(cacheKey);
  if (!cached) return null;
  tetModalCache.delete(cacheKey);
  tetModalCache.set(cacheKey, cached);
  return cached;
}

/** Inserts a solved 3D Tet-FEM result into the LRU cache and bumps the cache version. */
export function setCachedTetFemModes(cacheKey: string, result: TetFemModalResult): void {
  if (tetModalCache.has(cacheKey)) {
    tetModalCache.delete(cacheKey);
  } else if (tetModalCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = tetModalCache.keys().next().value;
    if (oldestKey !== undefined) tetModalCache.delete(oldestKey);
  }
  tetModalCache.set(cacheKey, result);
  tetFemCacheVersion++;
}

const INELIGIBLE_TET_FEM: TetFemEligibility = {
  eligible: false,
  reason: 'ineligible',
  targetVoxels: 0,
  maxVoxels: 0,
  nModes: 0,
};

/**
 * Determines whether a body should be upgraded with the 3D Tet-FEM modal eigensolver.
 *
 * Skips trivial single-primitive axis-aligned solids (spheres, boxes, cylinders,
 * capsules, ellipsoids) and explicitly tuned/string/membrane/joined-panel bodies
 * where analytical closed-form or 1D Rayleigh-Ritz solutions are already exact,
 * while enabling 3D Tet-FEM for:
 * - Hollow shells, bells, singing bowls, cups & vessels (`hollow_shell`)
 * - Arbitrary freehand Sculpt meshes & imported triangle meshes (`sculpt_mesh`)
 * - Asymmetric / irregular / notched plates (`asymmetric_plate`)
 * - CSG boolean castings & slotted solids (`csg_casting`)
 * - Multi-geom welded solids & tuning forks (`multi_geom_solid`)
 */
export function evaluateTetFemEligibility(
  node: SceneNode,
  section: Solid3DSectionAnalysis,
  isJoinedPanelBox = false,
): TetFemEligibility {
  if (
    isJoinedPanelBox ||
    node.acousticString !== undefined ||
    node.acousticMembrane !== undefined
  ) {
    return INELIGIBLE_TET_FEM;
  }

  let positiveCount = 0;
  let meshCount = 0;
  let nonArchCsgCount = 0;
  let hasSculptFlag = Boolean(node.sculptEdited || (node.sculptVersion ?? 0) > 0);

  const visit = (n: SceneNode, isRoot: boolean) => {
    if (!isRoot && ((n.joints?.length ?? 0) > 0 || n.simulation || n.acousticString || n.acousticMembrane)) {
      return;
    }
    if (n.sculptEdited || (n.sculptVersion ?? 0) > 0) hasSculptFlag = true;
    const geoms = n.geoms ?? [];
    const sourceGeoms = geoms.filter(
      (g) => !g.csgDerived && g.role !== 'visual' && g.role !== 'collision' && g.type !== 'plane',
    );
    const chosen =
      sourceGeoms.length > 0
        ? sourceGeoms
        : geoms.filter((g) => g.csgDerived === 'visual' && g.type === 'mesh');
    const allowCsg = n.csgEnabled !== false;
    const hasCollidingPos = chosen.some(
      (g) =>
        (!allowCsg || (g.csg !== 'difference' && g.csg !== 'intersection')) &&
        !(g.contype === 0 && g.conaffinity === 0),
    );

    for (const g of chosen) {
      const effectiveOp = allowCsg ? g.csg : undefined;
      if (effectiveOp === 'difference' || effectiveOp === 'intersection') {
        if (g.name !== 'luthier_arch' && g.name !== 'nodal_hole') {
          nonArchCsgCount++;
        }
        continue;
      }
      if (hasCollidingPos && g.contype === 0 && g.conaffinity === 0) continue;
      positiveCount++;
      if (g.type === 'mesh') meshCount++;
    }

    for (const ch of n.children ?? []) {
      visit(ch, false);
    }
  };

  visit(node, true);
  if (positiveCount === 0 && meshCount === 0) {
    return INELIGIBLE_TET_FEM;
  }
  // Single-bar tuned percussion (marimba, vibraphone, glockenspiel) uses the exact 1D arched-beam
  // Rayleigh-Ritz solver; multi-geom tuned instruments (e.g. steel tuning forks) still solve in 3D Tet-FEM.
  if (typeof node.tunedPitchHz === 'number' && positiveCount < 2) {
    return INELIGIBLE_TET_FEM;
  }

  const [hMin, bMid, lMax] = section.dimsSortedAsc;
  const isPlateAspect = bMid / Math.max(1e-5, hMin) >= 2.5 && lMax / Math.max(1e-5, bMid) < 1.85;

  if (section.hollowFraction >= 0.18) {
    return { eligible: true, reason: 'hollow_shell', targetVoxels: 180, maxVoxels: 240, nModes: 14 };
  }
  if (hasSculptFlag || meshCount > 0) {
    return { eligible: true, reason: 'sculpt_mesh', targetVoxels: 200, maxVoxels: 280, nModes: 14 };
  }
  if (isPlateAspect && (nonArchCsgCount > 0 || positiveCount >= 2)) {
    return { eligible: true, reason: 'asymmetric_plate', targetVoxels: 200, maxVoxels: 280, nModes: 14 };
  }
  if (nonArchCsgCount > 0) {
    return { eligible: true, reason: 'csg_casting', targetVoxels: 200, maxVoxels: 280, nModes: 14 };
  }
  if (positiveCount >= 2) {
    return { eligible: true, reason: 'multi_geom_solid', targetVoxels: 220, maxVoxels: 300, nModes: 14 };
  }

  return INELIGIBLE_TET_FEM;
}

export function solve3DTetFemModes(
  node: SceneNode,
  material: TetFemMaterialSpec,
  opts: TetFemModalOptions = {},
): TetFemModalResult | null {
  const nModes = Math.max(1, Math.min(64, Math.round(opts.nModes ?? 24)));
  const resolvedMat: Required<TetFemMaterialSpec> = {
    modulusGPa: Math.max(1e-4, material.modulusGPa),
    density: Math.max(1, material.density),
    poissonRatio: Math.max(0, Math.min(0.48, material.poissonRatio ?? 0.3)),
    qualityQ: Math.max(2, material.qualityQ ?? 400),
  };

  const cacheKey = computeTetFemCacheKey(node, resolvedMat, { ...opts, nModes });

  if (!opts.noCache) {
    const cached = getCachedTetFemModes(cacheKey);
    if (cached) return cached;
  }

  const t0 = performance.now();
  const mesh = buildVoxelTetMesh(node, opts);
  if (!mesh || mesh.tetCount === 0) return null;

  const { A, nodeMass, invSqrtMass, nodeAdj } = assembleTetElasticity(
    mesh,
    resolvedMat.modulusGPa * 1e9,
    resolvedMat.density,
    resolvedMat.poissonRatio,
  );

  const rigidBasis = buildRigidBodyBasis(mesh, nodeMass);
  const { eigenvalues, eigenvectors, solverMethod } = solveLowestElasticModes(
    A,
    nodeAdj,
    rigidBasis,
    nModes,
  );

  const frequenciesHz: number[] = [];
  const omegas: number[] = [];
  const modeShapes: Float64Array[] = [];
  const modeMaxDisp: number[] = [];

  for (let m = 0; m < eigenvalues.length; m++) {
    const omega = Math.sqrt(Math.max(0, eigenvalues[m]));
    const freq = omega / (2 * Math.PI);
    const y = eigenvectors[m];
    const phi = new Float64Array(y.length);
    let maxD = 0;
    for (let i = 0; i < mesh.nodeCount; i++) {
      const ix = 3 * i;
      const ux = y[ix] * invSqrtMass[ix];
      const uy = y[ix + 1] * invSqrtMass[ix + 1];
      const uz = y[ix + 2] * invSqrtMass[ix + 2];
      phi[ix] = ux;
      phi[ix + 1] = uy;
      phi[ix + 2] = uz;
      const d = Math.hypot(ux, uy, uz);
      if (d > maxD) maxD = d;
    }
    omegas.push(omega);
    frequenciesHz.push(freq);
    modeShapes.push(phi);
    modeMaxDisp.push(maxD);
  }

  const { radiationEfficiency, normalEnergyRatio, qualityFactors, decayTimesS } =
    computeRadiationAndDamping(mesh, omegas, modeShapes, resolvedMat.qualityQ);

  const solveTimeMs = performance.now() - t0;

  const result: TetFemModalResult = {
    signature: cacheKey,
    mesh,
    material: resolvedMat,
    frequenciesHz,
    omegas,
    modeShapes,
    modeMaxDisp,
    radiationEfficiency,
    normalEnergyRatio,
    qualityFactors,
    decayTimesS,
    stats: {
      voxelCount: mesh.voxelCount,
      tetCount: mesh.tetCount,
      nodeCount: mesh.nodeCount,
      dofCount: mesh.nodeCount * 3,
      boundaryTriCount: mesh.boundaryTris.length,
      gridDims: mesh.gridDims,
      solverMethod,
      solveTimeMs,
    },
  };

  if (!opts.noCache) {
    setCachedTetFemModes(cacheKey, result);
  }

  return result;
}

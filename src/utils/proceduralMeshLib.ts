// ---------------------------------------------------------------------------
// Procedural Geometry Helper Library (pure TypeScript, zero DOM/store deps)
//
// Runs inside the sandboxed proceduralMeshWorker (Web Worker) and in Node tests.
// All authoring coordinates are Z-up millimetres; `finalizeProceduralMesh`
// converts to Mesh's metres (renderVertices Z-up, vertices Y-up [x, z, -y])
// and converts vertex colors directly into a PaintLayer.
// ---------------------------------------------------------------------------

import { vertexColorsToPaintLayer } from './plyParser';
import type { PaintLayer } from './vertexPaint';

export interface ProceduralMesh {
  /** Z-up vertex positions in millimetres: [x0, y0, z0, ...] */
  positions: number[];
  /** Outward-wound triangle indices: [i0, j0, k0, ...] */
  faces: number[];
  /** Optional flat sRGB uint8 colors [r0, g0, b0, ...] (0..255, length = vertCount * 3). */
  colors?: Uint8Array;
}

export interface FinalizedProceduralMesh {
  /** Three.js Y-up vertices in metres. */
  vertices: number[];
  /** MuJoCo Z-up vertices in metres. */
  renderVertices: number[];
  faces: number[];
  paint?: PaintLayer;
  stats: {
    vertCount: number;
    faceCount: number;
    watertight: boolean;
    signedVolumeMm3: number;
    boundingBoxMm: {
      min: [number, number, number];
      max: [number, number, number];
      size: [number, number, number];
    };
  };
}

// ---------------------------------------------------------------------------
// Math & SDF primitives (all coordinates in mm)
// ---------------------------------------------------------------------------

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export function mix(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

export function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / (edge1 - edge0 || 1e-9), 0, 1);
  return t * t * (3 - 2 * t);
}

/** Polynomial smooth-min (Inigo Quilez). Smoothly blends two SDFs with fillet radius `k` (mm). */
export function smin(a: number, b: number, k: number): number {
  if (k <= 0) return a < b ? a : b;
  const h = clamp(0.5 + (0.5 * (b - a)) / k, 0, 1);
  return mix(b, a, h) - k * h * (1 - h);
}

/** Polynomial smooth-max (intersection with fillet radius `k`). */
export function smax(a: number, b: number, k: number): number {
  return -smin(-a, -b, k);
}

/** Smooth boolean subtraction (`a` minus `b` with fillet radius `k`). */
export function ssub(a: number, b: number, k: number): number {
  return smax(a, -b, k);
}

export function sdSphere(
  x: number, y: number, z: number,
  cx: number, cy: number, cz: number,
  r: number,
): number {
  return Math.hypot(x - cx, y - cy, z - cz) - r;
}

export function sdBox(
  x: number, y: number, z: number,
  cx: number, cy: number, cz: number,
  hx: number, hy: number, hz: number,
  r = 0,
): number {
  const qx = Math.abs(x - cx) - Math.max(0, hx - r);
  const qy = Math.abs(y - cy) - Math.max(0, hy - r);
  const qz = Math.abs(z - cz) - Math.max(0, hz - r);
  const out = Math.hypot(Math.max(qx, 0), Math.max(qy, 0), Math.max(qz, 0));
  const inside = Math.min(Math.max(qx, qy, qz), 0);
  return out + inside - r;
}

export function sdCapsule(
  x: number, y: number, z: number,
  ax: number, ay: number, az: number,
  bx: number, by: number, bz: number,
  r: number,
): number {
  const pax = x - ax, pay = y - ay, paz = z - az;
  const bax = bx - ax, bay = by - ay, baz = bz - az;
  const denom = bax * bax + bay * bay + baz * baz;
  const h = denom > 1e-12 ? clamp((pax * bax + pay * bay + paz * baz) / denom, 0, 1) : 0;
  return Math.hypot(pax - bax * h, pay - bay * h, paz - baz * h) - r;
}

/** Capsule whose radius tapers linearly from `r1` at `a` to `r2` at `b`. */
export function sdTaperedCapsule(
  x: number, y: number, z: number,
  ax: number, ay: number, az: number,
  bx: number, by: number, bz: number,
  r1: number, r2: number,
): number {
  const pax = x - ax, pay = y - ay, paz = z - az;
  const bax = bx - ax, bay = by - ay, baz = bz - az;
  const denom = bax * bax + bay * bay + baz * baz;
  const h = denom > 1e-12 ? clamp((pax * bax + pay * bay + paz * baz) / denom, 0, 1) : 0;
  const r = r1 + (r2 - r1) * h;
  return Math.hypot(pax - bax * h, pay - bay * h, paz - baz * h) - r;
}

export function sdEllipsoid(
  x: number, y: number, z: number,
  cx: number, cy: number, cz: number,
  rx: number, ry: number, rz: number,
): number {
  const px = x - cx, py = y - cy, pz = z - cz;
  const irx = 1 / Math.max(rx, 1e-6);
  const iry = 1 / Math.max(ry, 1e-6);
  const irz = 1 / Math.max(rz, 1e-6);
  const k0 = Math.hypot(px * irx, py * iry, pz * irz);
  if (k0 < 1e-9) return -Math.min(rx, ry, rz);
  const k1 = Math.hypot(px * irx * irx, py * iry * iry, pz * irz * irz);
  return (k0 * (k0 - 1)) / Math.max(k1, 1e-9);
}

/** Torus lying in the XY plane around the Z axis, centered at (cx, cy, cz). */
export function sdTorus(
  x: number, y: number, z: number,
  cx: number, cy: number, cz: number,
  majorR: number, minorR: number,
): number {
  const px = x - cx, py = y - cy, pz = z - cz;
  const qx = Math.hypot(px, py) - majorR;
  return Math.hypot(qx, pz) - minorR;
}

/** Exact flat-capped cone / frustum from `a` (radius `r1`) to `b` (radius `r2`). */
export function sdCone(
  x: number, y: number, z: number,
  ax: number, ay: number, az: number,
  bx: number, by: number, bz: number,
  r1: number, r2: number,
): number {
  const rba = r2 - r1;
  const bax = bx - ax, bay = by - ay, baz = bz - az;
  const baba = bax * bax + bay * bay + baz * baz;
  if (baba < 1e-12) return Math.hypot(x - ax, y - ay, z - az) - Math.max(r1, r2);

  const pax = x - ax, pay = y - ay, paz = z - az;
  const papa = pax * pax + pay * pay + paz * paz;
  const paba = (pax * bax + pay * bay + paz * baz) / baba;
  const xDist = Math.sqrt(Math.max(0, papa - paba * paba * baba));

  const cax = Math.max(0, xDist - (paba < 0.5 ? r1 : r2));
  const cay = Math.abs(paba - 0.5) - 0.5;

  const k = rba * rba + baba;
  const f = clamp((rba * (xDist - r1) + paba * baba) / k, 0, 1);
  const cbx = xDist - r1 - f * rba;
  const cby = paba - f;

  const s = cbx < 0 && cay < 0 ? -1 : 1;
  return s * Math.sqrt(Math.min(cax * cax + cay * cay * baba, cbx * cbx + cby * cby * baba));
}

/** Exact flat-capped cylinder from `a` to `b` of radius `r`. */
export function sdCylinder(
  x: number, y: number, z: number,
  ax: number, ay: number, az: number,
  bx: number, by: number, bz: number,
  r: number,
): number {
  return sdCone(x, y, z, ax, ay, az, bx, by, bz, r, r);
}

// ---------------------------------------------------------------------------
// Marching Tetrahedra (watertight, zero ambiguous cases) + Taubin smoothing
// ---------------------------------------------------------------------------

export interface SdfToMeshOptions {
  /** Bounding box minimum corner [x, y, z] in mm. */
  min: [number, number, number];
  /** Bounding box maximum corner [x, y, z] in mm. */
  max: [number, number, number];
  /** Target voxel size in mm (default: auto-sized to ~48 cells along longest axis). */
  resolutionMm?: number;
  /** Explicit cell count along longest axis (overrides resolutionMm if given). */
  resolution?: number;
  /** Shrinkage-free Taubin smoothing passes (default: 2; 0 disables). */
  smoothPasses?: number;
  /** Isosurface threshold (default: 0). */
  isoLevel?: number;
}

const MAX_SDF_CELLS = 160 * 160 * 160; // 4,096,000 cells safety cap

// 6 positively-oriented Kuhn tetrahedra subdividing a unit cube [0..1]^3.
// Corner bitmask: x + 2*y + 4*z.
const KUHN_TETS: readonly [number, number, number, number][] = [
  [0, 1, 3, 7],
  [0, 3, 2, 7],
  [0, 2, 6, 7],
  [0, 6, 4, 7],
  [0, 4, 5, 7],
  [0, 5, 1, 7],
];

/**
 * Sample an analytical SDF `fn(x, y, z) => signedDistanceMm` (negative = inside)
 * over `bounds` using conforming Marching Tetrahedra, followed by optional
 * shrinkage-free Taubin smoothing. Guarantees a watertight, outward-wound mesh.
 */
export function sdfToMesh(
  fn: (x: number, y: number, z: number) => number,
  options: SdfToMeshOptions,
): ProceduralMesh {
  const { min, max, smoothPasses = 2, isoLevel = 0 } = options;
  const sx = max[0] - min[0];
  const sy = max[1] - min[1];
  const sz = max[2] - min[2];
  if (!(sx > 0 && sy > 0 && sz > 0)) {
    throw new Error('sdfToMesh requires positive bounding box extents (max > min).');
  }

  const maxSpan = Math.max(sx, sy, sz);
  let step: number;
  if (options.resolution !== undefined && options.resolution > 0) {
    step = maxSpan / Math.min(160, Math.max(4, Math.round(options.resolution)));
  } else if (options.resolutionMm !== undefined && options.resolutionMm > 0) {
    step = options.resolutionMm;
  } else {
    step = maxSpan / 48;
  }

  // Pad by 1 cell on all 6 sides so the isosurface closes cleanly inside the grid.
  let nx = Math.max(4, Math.ceil(sx / step)) + 2;
  let ny = Math.max(4, Math.ceil(sy / step)) + 2;
  let nz = Math.max(4, Math.ceil(sz / step)) + 2;

  const totalCells = nx * ny * nz;
  if (totalCells > MAX_SDF_CELLS) {
    const shrink = Math.cbrt(MAX_SDF_CELLS / totalCells);
    nx = Math.max(4, Math.floor(nx * shrink));
    ny = Math.max(4, Math.floor(ny * shrink));
    nz = Math.max(4, Math.floor(nz * shrink));
    // Strictly enforce MAX_SDF_CELLS even on extreme aspect ratios where min-clamped axes stay at 4.
    while (nx * ny * nz > MAX_SDF_CELLS) {
      if (nx >= ny && nx >= nz) nx = Math.max(4, Math.floor(MAX_SDF_CELLS / (ny * nz)));
      else if (ny >= nx && ny >= nz) ny = Math.max(4, Math.floor(MAX_SDF_CELLS / (nx * nz)));
      else nz = Math.max(4, Math.floor(MAX_SDF_CELLS / (nx * ny)));
    }
  }

  const dx = sx / (nx - 2);
  const dy = sy / (ny - 2);
  const dz = sz / (nz - 2);
  const ox = min[0] - dx;
  const oy = min[1] - dy;
  const oz = min[2] - dz;

  const gx = nx + 1;
  const gy = ny + 1;
  const gz = nz + 1;
  const gxy = gx * gy;
  const totalPts = gx * gy * gz;

  const field = new Float32Array(totalPts);
  const epsBoundary = 1e-4;

  for (let k = 0; k < gz; k++) {
    const z = oz + k * dz;
    const isZBound = k === 0 || k === nz;
    const kOff = k * gxy;
    for (let j = 0; j < gy; j++) {
      const y = oy + j * dy;
      const isYBound = j === 0 || j === ny;
      const jkOff = kOff + j * gx;
      for (let i = 0; i < gx; i++) {
        if (isZBound || isYBound || i === 0 || i === nx) {
          field[jkOff + i] = epsBoundary;
        } else {
          const x = ox + i * dx;
          let v = fn(x, y, z) - isoLevel;
          if (!Number.isFinite(v)) v = 1;
          // Nudge exact zeros slightly positive to avoid degenerate zero-area triangles
          if (v === 0) v = 1e-7;
          field[jkOff + i] = v;
        }
      }
    }
  }

  const positions: number[] = [];
  const faces: number[] = [];
  const edgeVert = new Map<number, number>();

  const cornerX = new Float64Array(8);
  const cornerY = new Float64Array(8);
  const cornerZ = new Float64Array(8);
  const cornerIdx = new Int32Array(8);
  const cornerVal = new Float32Array(8);

  const interpEdge = (ca: number, cb: number): number => {
    const ia = cornerIdx[ca];
    const ib = cornerIdx[cb];
    const lo = ia < ib ? ia : ib;
    const hi = ia < ib ? ib : ia;
    const key = lo * totalPts + hi;
    let vIdx = edgeVert.get(key);
    if (vIdx !== undefined) return vIdx;

    const va = cornerVal[ca];
    const vb = cornerVal[cb];
    const denom = vb - va;
    const t = Math.abs(denom) > 1e-12 ? clamp(-va / denom, 0, 1) : 0.5;
    vIdx = positions.length / 3;
    positions.push(
      cornerX[ca] + (cornerX[cb] - cornerX[ca]) * t,
      cornerY[ca] + (cornerY[cb] - cornerY[ca]) * t,
      cornerZ[ca] + (cornerZ[cb] - cornerZ[ca]) * t,
    );
    edgeVert.set(key, vIdx);
    return vIdx;
  };

  const emitOrientedTri = (
    a: number, b: number, c: number,
    outDirX: number, outDirY: number, outDirZ: number,
  ) => {
    if (a === b || b === c || c === a) return;
    const ax = positions[a * 3], ay = positions[a * 3 + 1], az = positions[a * 3 + 2];
    const ux = positions[b * 3] - ax, uy = positions[b * 3 + 1] - ay, uz = positions[b * 3 + 2] - az;
    const vx = positions[c * 3] - ax, vy = positions[c * 3 + 1] - ay, vz = positions[c * 3 + 2] - az;
    const nxv = uy * vz - uz * vy;
    const nyv = uz * vx - ux * vz;
    const nzv = ux * vy - uy * vx;
    if (nxv * outDirX + nyv * outDirY + nzv * outDirZ >= 0) {
      faces.push(a, b, c);
    } else {
      faces.push(a, c, b);
    }
  };

  const inside: number[] = [];
  const outside: number[] = [];

  for (let k = 0; k < nz; k++) {
    const z0 = oz + k * dz;
    const z1 = z0 + dz;
    const k0 = k * gxy;
    const k1 = k0 + gxy;
    for (let j = 0; j < ny; j++) {
      const y0 = oy + j * dy;
      const y1 = y0 + dy;
      const j0 = j * gx;
      const j1 = j0 + gx;
      for (let i = 0; i < nx; i++) {
        const i000 = k0 + j0 + i;
        const i100 = i000 + 1;
        const i010 = k0 + j1 + i;
        const i110 = i010 + 1;
        const i001 = k1 + j0 + i;
        const i101 = i001 + 1;
        const i011 = k1 + j1 + i;
        const i111 = i011 + 1;

        const v0 = field[i000], v1 = field[i100], v2 = field[i010], v3 = field[i110];
        const v4 = field[i001], v5 = field[i101], v6 = field[i011], v7 = field[i111];

        const allNeg = v0 < 0 && v1 < 0 && v2 < 0 && v3 < 0 && v4 < 0 && v5 < 0 && v6 < 0 && v7 < 0;
        const allPos = v0 >= 0 && v1 >= 0 && v2 >= 0 && v3 >= 0 && v4 >= 0 && v5 >= 0 && v6 >= 0 && v7 >= 0;
        if (allNeg || allPos) continue;

        const x0 = ox + i * dx;
        const x1 = x0 + dx;
        cornerX[0] = x0; cornerY[0] = y0; cornerZ[0] = z0; cornerIdx[0] = i000; cornerVal[0] = v0;
        cornerX[1] = x1; cornerY[1] = y0; cornerZ[1] = z0; cornerIdx[1] = i100; cornerVal[1] = v1;
        cornerX[2] = x0; cornerY[2] = y1; cornerZ[2] = z0; cornerIdx[2] = i010; cornerVal[2] = v2;
        cornerX[3] = x1; cornerY[3] = y1; cornerZ[3] = z0; cornerIdx[3] = i110; cornerVal[3] = v3;
        cornerX[4] = x0; cornerY[4] = y0; cornerZ[4] = z1; cornerIdx[4] = i001; cornerVal[4] = v4;
        cornerX[5] = x1; cornerY[5] = y0; cornerZ[5] = z1; cornerIdx[5] = i101; cornerVal[5] = v5;
        cornerX[6] = x0; cornerY[6] = y1; cornerZ[6] = z1; cornerIdx[6] = i011; cornerVal[6] = v6;
        cornerX[7] = x1; cornerY[7] = y1; cornerZ[7] = z1; cornerIdx[7] = i111; cornerVal[7] = v7;

        for (let t = 0; t < 6; t++) {
          const tet = KUHN_TETS[t];
          inside.length = 0;
          outside.length = 0;
          for (let m = 0; m < 4; m++) {
            const c = tet[m];
            if (cornerVal[c] < 0) inside.push(c);
            else outside.push(c);
          }
          if (inside.length === 0 || outside.length === 0) continue;

          // Outward vector: from inside centroid to outside centroid
          let ix = 0, iy = 0, iz = 0;
          for (const c of inside) { ix += cornerX[c]; iy += cornerY[c]; iz += cornerZ[c]; }
          ix /= inside.length; iy /= inside.length; iz /= inside.length;

          let oxv = 0, oyv = 0, ozv = 0;
          for (const c of outside) { oxv += cornerX[c]; oyv += cornerY[c]; ozv += cornerZ[c]; }
          oxv /= outside.length; oyv /= outside.length; ozv /= outside.length;

          const odx = oxv - ix, ody = oyv - iy, odz = ozv - iz;

          if (inside.length === 1) {
            const a = interpEdge(inside[0], outside[0]);
            const b = interpEdge(inside[0], outside[1]);
            const c = interpEdge(inside[0], outside[2]);
            emitOrientedTri(a, b, c, odx, ody, odz);
          } else if (inside.length === 3) {
            const a = interpEdge(outside[0], inside[0]);
            const b = interpEdge(outside[0], inside[1]);
            const c = interpEdge(outside[0], inside[2]);
            emitOrientedTri(a, b, c, odx, ody, odz);
          } else {
            // 2 inside, 2 outside -> quad split into 2 triangles
            const p00 = interpEdge(inside[0], outside[0]);
            const p01 = interpEdge(inside[0], outside[1]);
            const p10 = interpEdge(inside[1], outside[0]);
            const p11 = interpEdge(inside[1], outside[1]);
            // Quad loop is p00 - p01 - p11 - p10
            emitOrientedTri(p00, p01, p11, odx, ody, odz);
            emitOrientedTri(p00, p11, p10, odx, ody, odz);
          }
        }
      }
    }
  }

  let mesh: ProceduralMesh = { positions, faces };
  if (smoothPasses > 0 && faces.length > 0) {
    mesh = taubinSmooth(mesh, smoothPasses);
  }
  return ensureOutwardWinding(mesh);
}

/** Shrinkage-free Taubin smoothing (alternating +lambda and mu Laplacian passes). */
export function taubinSmooth(
  mesh: ProceduralMesh,
  passes = 2,
  lambda = 0.5,
  mu = -0.53,
): ProceduralMesh {
  const nVerts = mesh.positions.length / 3;
  const clampedPasses = Math.min(50, Math.max(0, Math.round(passes)));
  if (nVerts === 0 || clampedPasses <= 0) return mesh;

  // Build deduplicated neighbor adjacency
  const neighbors: number[][] = Array.from({ length: nVerts }, () => []);
  const addEdge = (a: number, b: number) => {
    const la = neighbors[a];
    if (!la.includes(b)) la.push(b);
    const lb = neighbors[b];
    if (!lb.includes(a)) lb.push(a);
  };
  for (let i = 0; i < mesh.faces.length; i += 3) {
    const a = mesh.faces[i], b = mesh.faces[i + 1], c = mesh.faces[i + 2];
    addEdge(a, b);
    addEdge(b, c);
    addEdge(c, a);
  }

  const pos = mesh.positions.slice();
  const tmp = new Float64Array(pos.length);

  const step = (factor: number) => {
    for (let v = 0; v < nVerts; v++) {
      const nb = neighbors[v];
      const vx = pos[v * 3], vy = pos[v * 3 + 1], vz = pos[v * 3 + 2];
      if (nb.length === 0) {
        tmp[v * 3] = vx;
        tmp[v * 3 + 1] = vy;
        tmp[v * 3 + 2] = vz;
        continue;
      }
      let sx = 0, sy = 0, sz = 0;
      for (let k = 0; k < nb.length; k++) {
        const u = nb[k] * 3;
        sx += pos[u];
        sy += pos[u + 1];
        sz += pos[u + 2];
      }
      const inv = 1 / nb.length;
      tmp[v * 3] = vx + factor * (sx * inv - vx);
      tmp[v * 3 + 1] = vy + factor * (sy * inv - vy);
      tmp[v * 3 + 2] = vz + factor * (sz * inv - vz);
    }
    for (let i = 0; i < pos.length; i++) pos[i] = tmp[i];
  };

  for (let p = 0; p < clampedPasses; p++) {
    step(lambda);
    step(mu);
  }

  return { positions: pos, faces: mesh.faces.slice(), ...(mesh.colors ? { colors: mesh.colors } : {}) };
}

// ---------------------------------------------------------------------------
// Horizon-Stabilized Spline Lofting
// ---------------------------------------------------------------------------

export interface LoftSplineOptions {
  /** Control points along the spine [[x, y, z], ...] in mm (at least 2). */
  points: [number, number, number][];
  /**
   * Cross-section radius specification (mm):
   * - number: constant circular radius
   * - [rx, ry]: constant elliptical radii (local right, local up)
   * - array matching `points.length` of number or [rx, ry]
   */
  radii?: number | [number, number] | (number | [number, number])[];
  /** Optional parametric cross-section `(t, theta) => [rx, ry] | r` in mm (overrides `radii`). */
  profile?: (t: number, theta: number) => [number, number] | number;
  /** Optional radial surface displacement `(t, theta, r) => drMm` in mm (`t` in [0,1], `theta` in [0,2*PI)). */
  displace?: (t: number, theta: number, r: number) => number;
  /** Number of lengthwise subdivisions (default: max(24, points.length * 8), max 512). */
  segments?: number;
  /** Number of radial segments around each ring (default: 24, max 128). */
  radialSegments?: number;
  /** Total twist in degrees from start to end (default: 0). */
  twistDeg?: number;
  /** Frame stabilization mode: 'horizon' (world +Z up) or 'parallel' (Bishop parallel transport). */
  frame?: 'horizon' | 'parallel';
  /** Clamp any vertex below this Z plane (mm) for flat CNC/3D-print workholding. */
  flattenBaseZ?: number;
  /** Close start and end with caps (default: true; ignored if `closed: true`). */
  capEnds?: boolean;
  /** Close the spine into a loop (default: false). */
  closed?: boolean;
}

function catmullRom(p0: number, p1: number, p2: number, p3: number, t: number): number {
  const t2 = t * t;
  const t3 = t2 * t;
  return 0.5 * (
    2 * p1 +
    (-p0 + p2) * t +
    (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 +
    (-p0 + 3 * p1 - 3 * p2 + p3) * t3
  );
}

function normalize3(x: number, y: number, z: number): [number, number, number] {
  const len = Math.hypot(x, y, z);
  return len > 1e-12 ? [x / len, y / len, z / len] : [0, 0, 1];
}

function cross3(
  ax: number, ay: number, az: number,
  bx: number, by: number, bz: number,
): [number, number, number] {
  return [ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx];
}

/**
 * Loft a smooth tube/body along a 3D Catmull-Rom spline with horizon-stabilized
 * or parallel-transported frames, parametric cross-sections, end caps, and
 * optional flat-base clipping.
 */
export function loftSpline(options: LoftSplineOptions): ProceduralMesh {
  const pts = options.points;
  if (!Array.isArray(pts) || pts.length < 2) {
    throw new Error('loftSpline requires at least 2 control points.');
  }

  const closed = Boolean(options.closed);
  const capEnds = closed ? false : options.capEnds !== false;
  const segments = Math.max(2, Math.min(512, Math.round(options.segments ?? Math.max(24, pts.length * 8))));
  const radialSegs = Math.max(3, Math.min(128, Math.round(options.radialSegments ?? 24)));
  const twistRad = ((options.twistDeg ?? 0) * Math.PI) / 180;
  const frameMode = options.frame ?? 'horizon';

  // Sample spline centerline
  const ringCount = closed ? segments : segments + 1;
  const centers: [number, number, number][] = [];
  const n = pts.length;
  const spanCount = closed ? n : n - 1;

  for (let i = 0; i < ringCount; i++) {
    const u = closed ? (i / segments) * spanCount : (i / segments) * spanCount;
    const segIdx = Math.min(spanCount - 1, Math.floor(u));
    const localT = u - segIdx;

    const getPt = (idx: number): [number, number, number] => {
      if (closed) return pts[((idx % n) + n) % n];
      return pts[clamp(idx, 0, n - 1)];
    };
    const p0 = getPt(segIdx - 1);
    const p1 = getPt(segIdx);
    const p2 = getPt(segIdx + 1);
    const p3 = getPt(segIdx + 2);
    centers.push([
      catmullRom(p0[0], p1[0], p2[0], p3[0], localT),
      catmullRom(p0[1], p1[1], p2[1], p3[1], localT),
      catmullRom(p0[2], p1[2], p2[2], p3[2], localT),
    ]);
  }

  // Compute tangents
  const tangents: [number, number, number][] = [];
  for (let i = 0; i < ringCount; i++) {
    const prev = centers[closed ? (i - 1 + ringCount) % ringCount : Math.max(0, i - 1)];
    const next = centers[closed ? (i + 1) % ringCount : Math.min(ringCount - 1, i + 1)];
    tangents.push(normalize3(next[0] - prev[0], next[1] - prev[1], next[2] - prev[2]));
  }

  // Compute frames (right R, up U) orthogonal to tangent T
  const rights: [number, number, number][] = [];
  const ups: [number, number, number][] = [];

  for (let i = 0; i < ringCount; i++) {
    const [tx, ty, tz] = tangents[i];
    let rx: number, ry: number, rz: number;
    let ux: number, uy: number, uz: number;

    if (frameMode === 'horizon') {
      // Align local U with world +Z as closely as possible; fall back smoothly when nearly vertical.
      const dotZ = Math.abs(tz);
      if (dotZ < 0.995) {
        [rx, ry, rz] = normalize3(...cross3(tx, ty, tz, 0, 0, 1));
        [ux, uy, uz] = normalize3(...cross3(rx, ry, rz, tx, ty, tz));
      } else if (i > 0) {
        // Parallel-transport previous right vector across the vertical inflection
        const [prx, pry, prz] = rights[i - 1];
        const dot = prx * tx + pry * ty + prz * tz;
        [rx, ry, rz] = normalize3(prx - dot * tx, pry - dot * ty, prz - dot * tz);
        [ux, uy, uz] = normalize3(...cross3(rx, ry, rz, tx, ty, tz));
      } else {
        [rx, ry, rz] = normalize3(...cross3(tx, ty, tz, 0, 1, 0));
        [ux, uy, uz] = normalize3(...cross3(rx, ry, rz, tx, ty, tz));
      }
    } else {
      // Parallel transport (Bishop frame)
      if (i === 0) {
        const ref: [number, number, number] = Math.abs(tz) < 0.9 ? [0, 0, 1] : [0, 1, 0];
        [rx, ry, rz] = normalize3(...cross3(tx, ty, tz, ref[0], ref[1], ref[2]));
        [ux, uy, uz] = normalize3(...cross3(rx, ry, rz, tx, ty, tz));
      } else {
        const [prx, pry, prz] = rights[i - 1];
        const dot = prx * tx + pry * ty + prz * tz;
        [rx, ry, rz] = normalize3(prx - dot * tx, pry - dot * ty, prz - dot * tz);
        [ux, uy, uz] = normalize3(...cross3(rx, ry, rz, tx, ty, tz));
      }
    }

    rights.push([rx, ry, rz]);
    ups.push([ux, uy, uz]);
  }

  // For closed parallel-transported loops, distribute closing holonomy twist evenly so the seam matches cleanly.
  if (closed && frameMode === 'parallel' && ringCount > 2) {
    const [tx0, ty0, tz0] = tangents[0];
    const [rLastX, rLastY, rLastZ] = rights[ringCount - 1];
    const dotT = rLastX * tx0 + rLastY * ty0 + rLastZ * tz0;
    const [rWrapX, rWrapY, rWrapZ] = normalize3(rLastX - dotT * tx0, rLastY - dotT * ty0, rLastZ - dotT * tz0);
    const [r0x, r0y, r0z] = rights[0];
    const [u0x, u0y, u0z] = ups[0];
    const cosErr = clamp(rWrapX * r0x + rWrapY * r0y + rWrapZ * r0z, -1, 1);
    const sinErr = rWrapX * u0x + rWrapY * u0y + rWrapZ * u0z;
    const errAngle = Math.atan2(sinErr, cosErr);
    if (Math.abs(errAngle) > 1e-6) {
      for (let i = 1; i < ringCount; i++) {
        const corr = -errAngle * (i / ringCount);
        const c = Math.cos(corr), s = Math.sin(corr);
        const [rx, ry, rz] = rights[i];
        const [ux, uy, uz] = ups[i];
        rights[i] = [rx * c + ux * s, ry * c + uy * s, rz * c + uz * s];
        ups[i] = [-rx * s + ux * c, -ry * s + uy * c, -rz * s + uz * c];
      }
    }
  }

  // Helper to evaluate radii at parameter t in [0, 1]
  const evalRadii = (t: number, theta: number): [number, number] => {
    if (options.profile) {
      const res = options.profile(t, theta);
      if (Array.isArray(res)) return [Math.max(1e-4, res[0]), Math.max(1e-4, res[1])];
      const r = Math.max(1e-4, res);
      return [r, r];
    }
    const rad = options.radii ?? 5;
    if (typeof rad === 'number') {
      const r = Math.max(1e-4, rad);
      return [r, r];
    }
    if (!Array.isArray(rad) || rad.length === 0) {
      throw new Error('loftSpline radii must be a positive number, [rx, ry], or non-empty array.');
    }
    if (
      rad.length === 2 &&
      typeof rad[0] === 'number' &&
      typeof rad[1] === 'number' &&
      pts.length !== 2
    ) {
      return [Math.max(1e-4, rad[0]), Math.max(1e-4, rad[1])];
    }
    const arr = rad as (number | [number, number])[];
    const idxF = closed ? t * arr.length : t * (arr.length - 1);
    const i0 = Math.min(arr.length - 1, Math.floor(idxF));
    const i1 = closed ? (i0 + 1) % arr.length : Math.min(arr.length - 1, i0 + 1);
    const f = idxF - i0;
    const toPair = (v: number | [number, number]): [number, number] =>
      Array.isArray(v) ? [v[0], v[1]] : [v, v];
    const [a0, b0] = toPair(arr[i0]);
    const [a1, b1] = toPair(arr[i1]);
    return [Math.max(1e-4, mix(a0, a1, f)), Math.max(1e-4, mix(b0, b1, f))];
  };

  const positions: number[] = [];
  const faces: number[] = [];

  for (let i = 0; i < ringCount; i++) {
    const t = closed ? i / segments : i / segments;
    const [cx, cy, cz] = centers[i];
    const [rxv, ryv, rzv] = rights[i];
    const [uxv, uyv, uzv] = ups[i];
    const twist = twistRad * t;

    for (let j = 0; j < radialSegs; j++) {
      const theta = (j / radialSegs) * Math.PI * 2;
      let [radR, radU] = evalRadii(t, theta);
      if (options.displace) {
        const baseR = Math.hypot(Math.cos(theta) * radR, Math.sin(theta) * radU);
        const dr = options.displace(t, theta, baseR);
        if (Number.isFinite(dr) && dr !== 0) {
          const scale = Math.max(1e-4, baseR + dr) / Math.max(1e-4, baseR);
          radR *= scale;
          radU *= scale;
        }
      }
      const a = theta + twist;
      const ca = Math.cos(a) * radR;
      const sa = Math.sin(a) * radU;
      const vx = cx + rxv * ca + uxv * sa;
      const vy = cy + ryv * ca + uyv * sa;
      let vz = cz + rzv * ca + uzv * sa;
      if (options.flattenBaseZ !== undefined && vz < options.flattenBaseZ) {
        vz = options.flattenBaseZ;
      }
      positions.push(vx, vy, vz);
    }
  }

  // Side wall quads (outward-wound: R x U = -T? Let's check: R = T x Z, U = R x T, so R x U = R x (R x T) = -T;
  // moving +theta goes from R toward U, and +i goes along +T, so (a, c, b) vs (a, b, c) is checked by ensureOutwardWinding!)
  const ringPairs = closed ? ringCount : ringCount - 1;
  for (let i = 0; i < ringPairs; i++) {
    const r0 = i * radialSegs;
    const r1 = ((i + 1) % ringCount) * radialSegs;
    for (let j = 0; j < radialSegs; j++) {
      const jNext = (j + 1) % radialSegs;
      const a = r0 + j;
      const b = r0 + jNext;
      const c = r1 + jNext;
      const d = r1 + j;
      faces.push(a, d, c);
      faces.push(a, c, b);
    }
  }

  if (capEnds) {
    // Start cap
    const startCenterIdx = positions.length / 3;
    const [scx, scy, sczRaw] = centers[0];
    const scz = options.flattenBaseZ !== undefined && sczRaw < options.flattenBaseZ ? options.flattenBaseZ : sczRaw;
    positions.push(scx, scy, scz);
    for (let j = 0; j < radialSegs; j++) {
      const jNext = (j + 1) % radialSegs;
      faces.push(startCenterIdx, j, jNext);
    }

    // End cap
    const endCenterIdx = positions.length / 3;
    const lastRing = (ringCount - 1) * radialSegs;
    const [ecx, ecy, eczRaw] = centers[ringCount - 1];
    const ecz = options.flattenBaseZ !== undefined && eczRaw < options.flattenBaseZ ? options.flattenBaseZ : eczRaw;
    positions.push(ecx, ecy, ecz);
    for (let j = 0; j < radialSegs; j++) {
      const jNext = (j + 1) % radialSegs;
      faces.push(endCenterIdx, lastRing + jNext, lastRing + j);
    }
  }

  return ensureOutwardWinding({ positions, faces });
}

// ---------------------------------------------------------------------------
// Parametric Surface of Revolution (with Twist & Radial Displacement)
// ---------------------------------------------------------------------------

export interface RevolveProfileOptions {
  /** 2D profile points `[[r, z], ...]` in mm (`r >= 0`, at least 2 points). */
  profile: [number, number][];
  /** Radial segments around the Z axis (default: 48, clamped to 3..512). */
  segments?: number;
  /** Total twist in degrees from min Z to max Z (default: 0). */
  twistDeg?: number;
  /** Optional radial surface displacement `(z, theta, r) => drMm` in mm (`theta` in [0, 2*PI)). */
  displace?: (z: number, theta: number, r: number) => number;
  /** Close the bottom with a flat cap when the first profile point has `r > 0` (default: true; ignored for closed loops). */
  capBottom?: boolean;
  /** Close the top with a flat cap when the last profile point has `r > 0` (default: true; ignored for closed loops). */
  capTop?: boolean;
}

/**
 * Revolve a 2D `[r, z]` profile around the Z axis into a watertight,
 * outward-wound 3D mesh with optional spiral twist and radial displacement
 * `(z, theta, r) => drMm` — ideal for fluted planters, vases, and contoured handles.
 */
export function revolveProfile(options: RevolveProfileOptions): ProceduralMesh {
  const rawProfile = options?.profile;
  if (!Array.isArray(rawProfile) || rawProfile.length < 2) {
    throw new Error('revolveProfile requires a profile array of at least 2 [r, z] points in mm.');
  }

  // Validate and deduplicate consecutive coincident profile points
  const pts: [number, number][] = [];
  for (let i = 0; i < rawProfile.length; i++) {
    const pt = rawProfile[i];
    if (
      !Array.isArray(pt) ||
      pt.length < 2 ||
      typeof pt[0] !== 'number' ||
      typeof pt[1] !== 'number' ||
      !Number.isFinite(pt[0]) ||
      !Number.isFinite(pt[1])
    ) {
      throw new Error(`revolveProfile profile[${i}] must be [r, z] of finite numbers in mm.`);
    }
    if (pt[0] < -1e-6) {
      throw new Error(`revolveProfile profile[${i}] radius r must be >= 0 (got ${pt[0]}).`);
    }
    const r = Math.max(0, pt[0]);
    const z = pt[1];
    if (pts.length === 0) {
      pts.push([r, z]);
    } else {
      const prev = pts[pts.length - 1];
      if (Math.hypot(r - prev[0], z - prev[1]) > 1e-9) {
        pts.push([r, z]);
      }
    }
  }

  // Detect explicit closed profile loop (last point matches first point)
  let isClosedLoop = false;
  if (
    pts.length >= 3 &&
    Math.hypot(pts[pts.length - 1][0] - pts[0][0], pts[pts.length - 1][1] - pts[0][1]) <= 1e-9
  ) {
    pts.pop();
    isClosedLoop = true;
  }

  if (pts.length < 2) {
    throw new Error('revolveProfile requires at least 2 distinct [r, z] profile points.');
  }

  const segs = Math.max(3, Math.min(512, Math.round(options.segments ?? 48)));
  const twistRad = ((options.twistDeg ?? 0) * Math.PI) / 180;
  const capBottom = isClosedLoop ? false : options.capBottom !== false;
  const capTop = isClosedLoop ? false : options.capTop !== false;

  let zMin = Infinity;
  let zMax = -Infinity;
  for (const [, z] of pts) {
    if (z < zMin) zMin = z;
    if (z > zMax) zMax = z;
  }
  const zSpan = zMax - zMin;

  const positions: number[] = [];
  const faces: number[] = [];

  // Each profile point produces either a single pole vertex (when r <= 1e-6) or a ring of `segs` vertices.
  type RingEntry = { kind: 'pole'; idx: number; z: number } | { kind: 'ring'; start: number; z: number };
  const rings: RingEntry[] = [];

  for (let i = 0; i < pts.length; i++) {
    const [rBase, z] = pts[i];
    if (rBase <= 1e-6) {
      const idx = positions.length / 3;
      positions.push(0, 0, z);
      rings.push({ kind: 'pole', idx, z });
    } else {
      const start = positions.length / 3;
      const u = zSpan > 1e-9 ? (z - zMin) / zSpan : 0;
      const twist = twistRad * u;
      for (let j = 0; j < segs; j++) {
        const theta = (j / segs) * Math.PI * 2;
        let r = rBase;
        if (options.displace) {
          const dr = options.displace(z, theta, rBase);
          if (Number.isFinite(dr)) {
            r = Math.max(1e-4, rBase + dr);
          }
        }
        const a = theta + twist;
        positions.push(Math.cos(a) * r, Math.sin(a) * r, z);
      }
      rings.push({ kind: 'ring', start, z });
    }
  }

  // Emit side surfaces between consecutive profile entries
  const pairCount = isClosedLoop ? rings.length : rings.length - 1;
  for (let i = 0; i < pairCount; i++) {
    const cur = rings[i];
    const nxt = rings[(i + 1) % rings.length];
    if (cur.kind === 'ring' && nxt.kind === 'ring') {
      const r0 = cur.start;
      const r1 = nxt.start;
      for (let j = 0; j < segs; j++) {
        const jNext = (j + 1) % segs;
        const a = r0 + j;
        const b = r0 + jNext;
        const c = r1 + jNext;
        const d = r1 + j;
        faces.push(a, b, c);
        faces.push(a, c, d);
      }
    } else if (cur.kind === 'pole' && nxt.kind === 'ring') {
      const p0 = cur.idx;
      const r1 = nxt.start;
      for (let j = 0; j < segs; j++) {
        const jNext = (j + 1) % segs;
        faces.push(p0, r1 + jNext, r1 + j);
      }
    } else if (cur.kind === 'ring' && nxt.kind === 'pole') {
      const r0 = cur.start;
      const p1 = nxt.idx;
      for (let j = 0; j < segs; j++) {
        const jNext = (j + 1) % segs;
        faces.push(r0 + j, r0 + jNext, p1);
      }
    }
  }

  // Optional bottom and top flat caps when open ends have r > 0
  const firstRing = rings[0];
  if (capBottom && firstRing.kind === 'ring') {
    const poleIdx = positions.length / 3;
    positions.push(0, 0, firstRing.z);
    for (let j = 0; j < segs; j++) {
      const jNext = (j + 1) % segs;
      faces.push(poleIdx, firstRing.start + jNext, firstRing.start + j);
    }
  }

  const lastRing = rings[rings.length - 1];
  if (capTop && lastRing.kind === 'ring') {
    const poleIdx = positions.length / 3;
    positions.push(0, 0, lastRing.z);
    for (let j = 0; j < segs; j++) {
      const jNext = (j + 1) % segs;
      faces.push(poleIdx, lastRing.start + j, lastRing.start + jNext);
    }
  }

  return ensureOutwardWinding({ positions, faces });
}

// ---------------------------------------------------------------------------
// 2D Polygon Triangulation (Ear-Clipping + Hole Bridging) & Extrusion
// ---------------------------------------------------------------------------

function signedArea2D(pts: [number, number][]): number {
  let area = 0;
  for (let i = 0; i < pts.length; i++) {
    const j = (i + 1) % pts.length;
    area += pts[i][0] * pts[j][1] - pts[j][0] * pts[i][1];
  }
  return area * 0.5;
}

function pointInTri2D(
  px: number, py: number,
  ax: number, ay: number,
  bx: number, by: number,
  cx: number, cy: number,
): boolean {
  const c1 = (bx - ax) * (py - ay) - (by - ay) * (px - ax);
  const c2 = (cx - bx) * (py - by) - (cy - by) * (px - bx);
  const c3 = (ax - cx) * (py - cy) - (ay - cy) * (px - cx);
  return c1 >= -1e-9 && c2 >= -1e-9 && c3 >= -1e-9;
}

/** Triangulate a simple CCW 2D polygon via ear-clipping. Returns index triples into `poly`. */
export function triangulatePolygon2D(poly: [number, number][]): number[] {
  const n = poly.length;
  if (n < 3) return [];
  const indices: number[] = [];
  for (let i = 0; i < n; i++) indices.push(i);
  const tris: number[] = [];

  let guard = n * n * 2;
  while (indices.length > 3 && guard-- > 0) {
    let clipped = false;
    const len = indices.length;
    for (let i = 0; i < len; i++) {
      const iPrev = indices[(i - 1 + len) % len];
      const iCurr = indices[i];
      const iNext = indices[(i + 1) % len];
      const [ax, ay] = poly[iPrev];
      const [bx, by] = poly[iCurr];
      const [cx, cy] = poly[iNext];

      const cross = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
      if (cross <= 1e-10) continue; // reflex or collinear

      let containsAny = false;
      for (let k = 0; k < len; k++) {
        const idx = indices[k];
        if (idx === iPrev || idx === iCurr || idx === iNext) continue;
        const [px, py] = poly[idx];
        // Ignore coinciding bridge vertices
        if (
          (Math.abs(px - ax) < 1e-9 && Math.abs(py - ay) < 1e-9) ||
          (Math.abs(px - bx) < 1e-9 && Math.abs(py - by) < 1e-9) ||
          (Math.abs(px - cx) < 1e-9 && Math.abs(py - cy) < 1e-9)
        ) {
          continue;
        }
        if (pointInTri2D(px, py, ax, ay, bx, by, cx, cy)) {
          containsAny = true;
          break;
        }
      }
      if (!containsAny) {
        tris.push(iPrev, iCurr, iNext);
        indices.splice(i, 1);
        clipped = true;
        break;
      }
    }
    if (!clipped) {
      // Degenerate/collinear fallback: clip the sharpest remaining ear
      tris.push(indices[0], indices[1], indices[2]);
      indices.splice(1, 1);
    }
  }
  if (indices.length === 3) {
    tris.push(indices[0], indices[1], indices[2]);
  }
  return tris;
}

/** Merge a CW hole into a CCW outer loop using the rightmost-vertex horizontal-ray bridge. */
function bridgeHoleIntoOuter(
  outer: { pt: [number, number]; origIdx: number }[],
  hole: { pt: [number, number]; origIdx: number }[],
): { pt: [number, number]; origIdx: number }[] {
  // 1. Find rightmost vertex M of the hole
  let mIdx = 0;
  for (let i = 1; i < hole.length; i++) {
    if (hole[i].pt[0] > hole[mIdx].pt[0]) mIdx = i;
  }
  const [mx, my] = hole[mIdx].pt;

  // 2. Shoot ray +X from M to find closest intersecting edge on outer
  let bestX = Infinity;
  let bestEdgeIdx = -1;
  for (let i = 0; i < outer.length; i++) {
    const j = (i + 1) % outer.length;
    const [ax, ay] = outer[i].pt;
    const [bx, by] = outer[j].pt;
    if ((ay <= my && by > my) || (by <= my && ay > my)) {
      const ix = ax + ((my - ay) * (bx - ax)) / (by - ay);
      if (ix >= mx - 1e-9 && ix < bestX) {
        bestX = ix;
        bestEdgeIdx = i;
      }
    }
  }

  // Pick visible vertex P on outer (endpoint with larger X of best edge, or closest to M)
  let pIdx = 0;
  if (bestEdgeIdx >= 0) {
    const j = (bestEdgeIdx + 1) % outer.length;
    pIdx = outer[bestEdgeIdx].pt[0] >= outer[j].pt[0] ? bestEdgeIdx : j;
    const [px, py] = outer[pIdx].pt;
    // Only check for reflex vertices inside (M, I, P) when I != P (non-degenerate triangle)
    const triArea2 = (bestX - mx) * (py - my);
    if (Math.abs(triArea2) > 1e-9) {
      // Orient (M, I, P) CCW for pointInTri2D
      const [bx, by, cx, cy] = triArea2 > 0 ? [bestX, my, px, py] : [px, py, bestX, my];
      let bestAngle = Infinity;
      let bestDist2 = Infinity;
      for (let k = 0; k < outer.length; k++) {
        if (k === pIdx) continue;
        const [rx, ry] = outer[k].pt;
        if (rx < mx - 1e-9) continue;
        if (pointInTri2D(rx, ry, mx, my, bx, by, cx, cy)) {
          const ang = Math.abs(Math.atan2(ry - my, rx - mx));
          const d2 = (rx - mx) ** 2 + (ry - my) ** 2;
          if (ang < bestAngle - 1e-9 || (Math.abs(ang - bestAngle) <= 1e-9 && d2 < bestDist2)) {
            bestAngle = ang;
            bestDist2 = d2;
            pIdx = k;
          }
        }
      }
    }
  } else {
    // Fallback: closest vertex on outer
    let bestD2 = Infinity;
    for (let i = 0; i < outer.length; i++) {
      const d2 = (outer[i].pt[0] - mx) ** 2 + (outer[i].pt[1] - my) ** 2;
      if (d2 < bestD2) {
        bestD2 = d2;
        pIdx = i;
      }
    }
  }

  // Splice hole into outer at pIdx <-> mIdx
  const merged: { pt: [number, number]; origIdx: number }[] = [];
  for (let i = 0; i <= pIdx; i++) merged.push(outer[i]);
  for (let i = 0; i < hole.length; i++) merged.push(hole[(mIdx + i) % hole.length]);
  merged.push(hole[mIdx]);
  merged.push(outer[pIdx]);
  for (let i = pIdx + 1; i < outer.length; i++) merged.push(outer[i]);
  return merged;
}

export interface ExtrudePolygonOptions {
  /** Optional inner hole loops (2D points in mm). */
  holes?: [number, number][][];
  /** Base Z elevation in mm (default: 0). */
  z0?: number;
}

function dedupeLoop2D(pts: [number, number][]): [number, number][] {
  const out: [number, number][] = [];
  for (const p of pts) {
    if (out.length === 0) {
      out.push(p);
    } else {
      const prev = out[out.length - 1];
      if (Math.hypot(p[0] - prev[0], p[1] - prev[1]) > 1e-9) out.push(p);
    }
  }
  while (out.length > 1 && Math.hypot(out[out.length - 1][0] - out[0][0], out[out.length - 1][1] - out[0][1]) <= 1e-9) {
    out.pop();
  }
  return out;
}

/**
 * Extrude an arbitrary 2D polygon (with optional holes) cleanly into a
 * watertight, planar-faceted 3D prism — ideal for Unfolding CNC!
 */
export function extrudePolygon(
  outer: [number, number][],
  heightMm: number,
  options: ExtrudePolygonOptions = {},
): ProceduralMesh {
  if (!Array.isArray(outer)) {
    throw new Error('extrudePolygon requires an outer loop of at least 3 2D points.');
  }
  const cleanOuter = dedupeLoop2D(outer);
  if (cleanOuter.length < 3) {
    throw new Error('extrudePolygon requires an outer loop of at least 3 distinct 2D points.');
  }
  if (!(heightMm > 0)) {
    throw new Error('extrudePolygon requires positive heightMm.');
  }

  const z0 = options.z0 ?? 0;
  const z1 = z0 + heightMm;

  // Ensure outer is CCW, holes are CW
  const outerLoop: [number, number][] = signedArea2D(cleanOuter) >= 0 ? cleanOuter : cleanOuter.slice().reverse();
  const holeLoops: [number, number][][] = (options.holes ?? [])
    .map(dedupeLoop2D)
    .filter((h) => h.length >= 3)
    .map((h) => (signedArea2D(h) <= 0 ? h : h.slice().reverse()));

  // Build unified vertex list: bottom ring(s) [0..total2D-1], top ring(s) [total2D..2*total2D-1]
  const allPts2D: [number, number][] = [];
  const loopRanges: { start: number; len: number }[] = [];

  const pushLoop = (loop: [number, number][]) => {
    const start = allPts2D.length;
    for (const p of loop) allPts2D.push(p);
    loopRanges.push({ start, len: loop.length });
  };
  pushLoop(outerLoop);
  for (const h of holeLoops) pushLoop(h);

  const total2D = allPts2D.length;
  const positions: number[] = [];
  for (let i = 0; i < total2D; i++) positions.push(allPts2D[i][0], allPts2D[i][1], z0);
  for (let i = 0; i < total2D; i++) positions.push(allPts2D[i][0], allPts2D[i][1], z1);

  // Bridge holes into outer sorted by rightmost X descending
  let merged = outerLoop.map((pt, i) => ({ pt, origIdx: loopRanges[0].start + i }));
  const holesWithMaxX = holeLoops
    .map((loop, idx) => ({
      loop: loop.map((pt, i) => ({ pt, origIdx: loopRanges[idx + 1].start + i })),
      maxX: Math.max(...loop.map((p) => p[0])),
    }))
    .sort((a, b) => b.maxX - a.maxX);

  for (const h of holesWithMaxX) {
    merged = bridgeHoleIntoOuter(merged, h.loop);
  }

  const capTrisLocal = triangulatePolygon2D(merged.map((m) => m.pt));
  const faces: number[] = [];

  // Top cap (+Z normal, CCW) and bottom cap (-Z normal, CW)
  for (let i = 0; i < capTrisLocal.length; i += 3) {
    const a = merged[capTrisLocal[i]].origIdx;
    const b = merged[capTrisLocal[i + 1]].origIdx;
    const c = merged[capTrisLocal[i + 2]].origIdx;
    if (a === b || b === c || c === a) continue;
    faces.push(total2D + a, total2D + b, total2D + c);
    faces.push(a, c, b);
  }

  // Side walls for outer (CCW -> outward normal) and holes (CW -> inward toward hole center)
  for (const { start, len } of loopRanges) {
    for (let i = 0; i < len; i++) {
      const b0 = start + i;
      const b1 = start + ((i + 1) % len);
      const t0 = total2D + b0;
      const t1 = total2D + b1;
      faces.push(b0, b1, t1);
      faces.push(b0, t1, t0);
    }
  }

  return ensureOutwardWinding({ positions, faces });
}

/** Convenience wrapper: extrude a circular ring / hollow cylinder. */
export function extrudeRing(
  outerRadiusMm: number,
  innerRadiusMm: number,
  heightMm: number,
  segments = 32,
  z0 = 0,
): ProceduralMesh {
  if (!(outerRadiusMm > 0)) {
    throw new Error('extrudeRing requires outerRadiusMm > 0.');
  }
  if (innerRadiusMm < 0 || innerRadiusMm >= outerRadiusMm) {
    throw new Error('extrudeRing requires 0 <= innerRadiusMm < outerRadiusMm.');
  }
  const segs = Math.max(6, Math.round(segments));
  const outer: [number, number][] = [];
  const inner: [number, number][] = [];
  for (let i = 0; i < segs; i++) {
    const a = (i / segs) * Math.PI * 2;
    outer.push([Math.cos(a) * outerRadiusMm, Math.sin(a) * outerRadiusMm]);
    if (innerRadiusMm > 0) {
      inner.push([Math.cos(a) * innerRadiusMm, Math.sin(a) * innerRadiusMm]);
    }
  }
  return extrudePolygon(outer, heightMm, {
    ...(inner.length ? { holes: [inner] } : {}),
    z0,
  });
}

// ---------------------------------------------------------------------------
// Mesh composition, transforms, coloring, winding & finalization
// ---------------------------------------------------------------------------

/** Signed volume of a closed triangle mesh in mm³ (positive = outward winding). */
export function signedVolumeMm3(positions: number[], faces: number[]): number {
  let vol = 0;
  for (let i = 0; i < faces.length; i += 3) {
    const a = faces[i] * 3, b = faces[i + 1] * 3, c = faces[i + 2] * 3;
    const ax = positions[a], ay = positions[a + 1], az = positions[a + 2];
    const bx = positions[b], by = positions[b + 1], bz = positions[b + 2];
    const cx = positions[c], cy = positions[c + 1], cz = positions[c + 2];
    vol += (
      ax * (by * cz - bz * cy) -
      ay * (bx * cz - bz * cx) +
      az * (bx * cy - by * cx)
    ) / 6;
  }
  return vol;
}

/** Flip triangle winding if total signed volume is negative. */
export function ensureOutwardWinding(mesh: ProceduralMesh): ProceduralMesh {
  if (mesh.faces.length < 3) return mesh;
  if (signedVolumeMm3(mesh.positions, mesh.faces) < 0) {
    const flipped = mesh.faces.slice();
    for (let i = 0; i < flipped.length; i += 3) {
      const tmp = flipped[i + 1];
      flipped[i + 1] = flipped[i + 2];
      flipped[i + 2] = tmp;
    }
    return { ...mesh, faces: flipped };
  }
  return mesh;
}

/** Merge multiple procedural meshes into one mesh (preserving vertex colors if any). */
export function mergeMeshes(meshes: ProceduralMesh[]): ProceduralMesh {
  const positions: number[] = [];
  const faces: number[] = [];
  const anyColors = meshes.some((m) => m.colors && m.colors.length >= m.positions.length);
  const colors: number[] | null = anyColors ? [] : null;

  for (const m of meshes) {
    const baseVert = positions.length / 3;
    for (let i = 0; i < m.positions.length; i++) positions.push(m.positions[i]);
    for (let i = 0; i < m.faces.length; i++) faces.push(m.faces[i] + baseVert);
    if (colors) {
      const vc = m.positions.length / 3;
      if (m.colors && m.colors.length >= vc * 3) {
        for (let i = 0; i < vc * 3; i++) colors.push(m.colors[i]);
      } else {
        for (let i = 0; i < vc * 3; i++) colors.push(204);
      }
    }
  }
  return {
    positions,
    faces,
    ...(colors ? { colors: new Uint8Array(colors) } : {}),
  };
}

/** Apply scale, XYZ Euler rotation (degrees), and translation (mm) to a mesh. */
export function transformMesh(
  mesh: ProceduralMesh,
  opts: {
    translate?: [number, number, number];
    rotateDeg?: [number, number, number];
    scale?: number | [number, number, number];
  },
): ProceduralMesh {
  const [sx, sy, sz] =
    opts.scale === undefined
      ? [1, 1, 1]
      : typeof opts.scale === 'number'
        ? [opts.scale, opts.scale, opts.scale]
        : opts.scale;
  const [tx, ty, tz] = opts.translate ?? [0, 0, 0];
  const [rx, ry, rz] = (opts.rotateDeg ?? [0, 0, 0]).map((d) => (d * Math.PI) / 180);

  const cx = Math.cos(rx), sxr = Math.sin(rx);
  const cy = Math.cos(ry), syr = Math.sin(ry);
  const cz = Math.cos(rz), szr = Math.sin(rz);

  const out = new Array<number>(mesh.positions.length);
  for (let i = 0; i < mesh.positions.length; i += 3) {
    let x = mesh.positions[i] * sx;
    let y = mesh.positions[i + 1] * sy;
    let z = mesh.positions[i + 2] * sz;

    // Rotate X -> Y -> Z
    if (rx !== 0) {
      const ny = y * cx - z * sxr;
      const nz = y * sxr + z * cx;
      y = ny; z = nz;
    }
    if (ry !== 0) {
      const nx = x * cy + z * syr;
      const nz = -x * syr + z * cy;
      x = nx; z = nz;
    }
    if (rz !== 0) {
      const nx = x * cz - y * szr;
      const ny = x * szr + y * cz;
      x = nx; y = ny;
    }

    out[i] = x + tx;
    out[i + 1] = y + ty;
    out[i + 2] = z + tz;
  }

  return ensureOutwardWinding({
    positions: out,
    faces: mesh.faces.slice(),
    ...(mesh.colors ? { colors: new Uint8Array(mesh.colors) } : {}),
  });
}

/** Area-weighted smooth unit vertex normals for a mesh. */
export function computeVertexNormalsMm(positions: number[], faces: number[]): Float32Array {
  const nVerts = positions.length / 3;
  const normals = new Float32Array(nVerts * 3);
  for (let i = 0; i < faces.length; i += 3) {
    const a = faces[i] * 3, b = faces[i + 1] * 3, c = faces[i + 2] * 3;
    const ux = positions[b] - positions[a], uy = positions[b + 1] - positions[a + 1], uz = positions[b + 2] - positions[a + 2];
    const vx = positions[c] - positions[a], vy = positions[c + 1] - positions[a + 1], vz = positions[c + 2] - positions[a + 2];
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    normals[a] += nx; normals[a + 1] += ny; normals[a + 2] += nz;
    normals[b] += nx; normals[b + 1] += ny; normals[b + 2] += nz;
    normals[c] += nx; normals[c + 1] += ny; normals[c + 2] += nz;
  }
  for (let v = 0; v < nVerts; v++) {
    const o = v * 3;
    const len = Math.hypot(normals[o], normals[o + 1], normals[o + 2]);
    if (len > 1e-12) {
      normals[o] /= len;
      normals[o + 1] /= len;
      normals[o + 2] /= len;
    } else {
      normals[o + 2] = 1;
    }
  }
  return normals;
}

/**
 * Color every vertex of a procedural mesh using `fn(x, y, z, nx, ny, nz) => [r, g, b]`
 * where coordinates are in mm and `[r, g, b]` are sRGB bytes in `0..255`.
 */
export function colorVertices(
  mesh: ProceduralMesh,
  fn: (x: number, y: number, z: number, nx: number, ny: number, nz: number) => [number, number, number],
): ProceduralMesh {
  const nVerts = mesh.positions.length / 3;
  const normals = computeVertexNormalsMm(mesh.positions, mesh.faces);
  const colors = new Uint8Array(nVerts * 3);
  for (let v = 0; v < nVerts; v++) {
    const o = v * 3;
    const [r, g, b] = fn(
      mesh.positions[o], mesh.positions[o + 1], mesh.positions[o + 2],
      normals[o], normals[o + 1], normals[o + 2],
    );
    colors[o] = clamp(Math.round(Number.isFinite(r) ? r : 0), 0, 255);
    colors[o + 1] = clamp(Math.round(Number.isFinite(g) ? g : 0), 0, 255);
    colors[o + 2] = clamp(Math.round(Number.isFinite(b) ? b : 0), 0, 255);
  }
  return { ...mesh, colors };
}

/** Check if every undirected edge is shared by exactly 2 triangles (watertight manifold). */
function checkWatertight(vertCount: number, faces: number[]): boolean {
  if (faces.length < 12) return false;
  const edgeCounts = new Map<number, number>();
  for (let i = 0; i < faces.length; i += 3) {
    const a = faces[i], b = faces[i + 1], c = faces[i + 2];
    for (const [u, v] of [[a, b], [b, c], [c, a]]) {
      const lo = u < v ? u : v;
      const hi = u < v ? v : u;
      const key = lo * vertCount + hi;
      edgeCounts.set(key, (edgeCounts.get(key) ?? 0) + 1);
    }
  }
  for (const cnt of edgeCounts.values()) {
    if (cnt !== 2) return false;
  }
  return true;
}

const MAX_PROCEDURAL_VERTS = 500_000;
const MAX_PROCEDURAL_FACES = 1_000_000;

/** Convert a mm Z-up ProceduralMesh into Mesh's metre SceneGeom arrays + PaintLayer + stats. */
export function finalizeProceduralMesh(mesh: ProceduralMesh): FinalizedProceduralMesh {
  if (!Array.isArray(mesh.positions) || mesh.positions.length % 3 !== 0) {
    throw new Error('Procedural mesh positions must be an array whose length is a multiple of 3.');
  }
  if (!Array.isArray(mesh.faces) || mesh.faces.length % 3 !== 0) {
    throw new Error('Procedural mesh faces must be an array whose length is a multiple of 3.');
  }
  const nVerts = mesh.positions.length / 3;
  const nFaces = mesh.faces.length / 3;
  if (nVerts === 0 || nFaces === 0) {
    throw new Error('Procedural script produced an empty mesh (0 triangles).');
  }
  if (nVerts > MAX_PROCEDURAL_VERTS || nFaces > MAX_PROCEDURAL_FACES) {
    throw new Error(
      `Procedural mesh exceeds safety limit (${nVerts.toLocaleString()} verts / ${nFaces.toLocaleString()} faces; max ${MAX_PROCEDURAL_VERTS.toLocaleString()} verts, ${MAX_PROCEDURAL_FACES.toLocaleString()} faces).`,
    );
  }
  for (let i = 0; i < mesh.positions.length; i++) {
    if (!Number.isFinite(mesh.positions[i])) {
      throw new Error(`Procedural mesh contains non-finite vertex coordinate at index ${i}.`);
    }
  }
  for (let i = 0; i < mesh.faces.length; i++) {
    const idx = mesh.faces[i];
    if (!Number.isInteger(idx) || idx < 0 || idx >= nVerts) {
      throw new Error(`Procedural mesh contains invalid face vertex index ${String(idx)} (valid range 0..${nVerts - 1}).`);
    }
  }

  const oriented = ensureOutwardWinding(mesh);

  const renderVertices = new Array<number>(nVerts * 3);
  const vertices = new Array<number>(nVerts * 3);
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];

  for (let v = 0; v < nVerts; v++) {
    const o = v * 3;
    const xMm = oriented.positions[o];
    const yMm = oriented.positions[o + 1];
    const zMm = oriented.positions[o + 2];
    if (xMm < min[0]) min[0] = xMm;
    if (xMm > max[0]) max[0] = xMm;
    if (yMm < min[1]) min[1] = yMm;
    if (yMm > max[1]) max[1] = yMm;
    if (zMm < min[2]) min[2] = zMm;
    if (zMm > max[2]) max[2] = zMm;

    const xm = xMm * 0.001;
    const ym = yMm * 0.001;
    const zm = zMm * 0.001;
    renderVertices[o] = xm;
    renderVertices[o + 1] = ym;
    renderVertices[o + 2] = zm;
    // Three.js Y-up: (x, z, -y)
    vertices[o] = xm;
    vertices[o + 1] = zm;
    vertices[o + 2] = -ym;
  }

  const paint = oriented.colors
    ? vertexColorsToPaintLayer(oriented.colors, nVerts)
    : undefined;

  return {
    vertices,
    renderVertices,
    faces: oriented.faces,
    ...(paint ? { paint } : {}),
    stats: {
      vertCount: nVerts,
      faceCount: oriented.faces.length / 3,
      watertight: checkWatertight(nVerts, oriented.faces),
      signedVolumeMm3: signedVolumeMm3(oriented.positions, oriented.faces),
      boundingBoxMm: {
        min,
        max,
        size: [max[0] - min[0], max[1] - min[1], max[2] - min[2]],
      },
    },
  };
}

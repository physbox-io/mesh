/**
 * Fine isotropic 2D-pattern remeshing for garment sleeve panels (~11 mm).
 *
 * Keeps `garmentShell` coarse (fast SDF, SurfaceNets, LSCM/ARAP) while refining
 * ONLY the interior of flattened 2D sleeve panels with a 60° equilateral lattice
 * and constrained Delaunay triangulation. Every boundary / outline / seam / dart
 * vertex stays fixed in place (exact `uv`, shell `id`, and 3D position), so
 * armhole, underarm, forearm, and hind-arm seams stay 1:1 welded to adjacent
 * panels and all seam bends, notches, trims, and sew-on sleeves remain intact.
 *
 * Pure and store-free.
 */

import { delaunay } from './delaunay';
import type { FlatPiece } from './garmentFlatten';

type V2 = [number, number];

/** Default target interior edge length for sleeve remeshing, metres (11 mm). */
export const DEFAULT_SLEEVE_REMESH_STEP = 0.011;

/** Clearance from boundary / constrained edges as a fraction of `step`. */
const BOUNDARY_CLEARANCE = 0.52;

export interface RemeshedPanel {
  flat: FlatPiece;
  /** 3D shell-frame position of every vertex in `flat.uv` (exact shell point on boundary, barycentrically lifted inside). */
  points3d: number[][];
}

/**
 * Spatial index for fast point-in-polygon (even-odd) and minimum distance to
 * polygon edges, binned by row and grid cell.
 */
function polyIndex(poly: V2[], cell: number) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [x, y] of poly) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  const cSize = Math.max(1e-4, cell);
  const nx = Math.max(1, Math.ceil((maxX - minX) / cSize) + 1);
  const ny = Math.max(1, Math.ceil((maxY - minY) / cSize) + 1);
  const rows: number[][] = Array.from({ length: ny }, () => []);
  const cells = new Map<number, number[]>();
  const cx = (x: number) => Math.min(nx - 1, Math.max(0, Math.floor((x - minX) / cSize)));
  const cy = (y: number) => Math.min(ny - 1, Math.max(0, Math.floor((y - minY) / cSize)));
  for (let i = 0; i < poly.length; i++) {
    const [ax, ay] = poly[i], [bx, by] = poly[(i + 1) % poly.length];
    const r0 = cy(Math.min(ay, by)), r1 = cy(Math.max(ay, by));
    const c0 = cx(Math.min(ax, bx)), c1 = cx(Math.max(ax, bx));
    for (let r = r0; r <= r1; r++) {
      rows[r].push(i);
      for (let c = c0; c <= c1; c++) {
        const k = r * nx + c;
        let list = cells.get(k);
        if (!list) cells.set(k, (list = []));
        list.push(i);
      }
    }
  }
  return {
    inside([x, y]: V2): boolean {
      if (y < minY || y > maxY || x < minX || x > maxX) return false;
      let c = false;
      for (const i of rows[cy(y)]) {
        const j = (i + 1) % poly.length;
        const [xi, yi] = poly[j], [xj, yj] = poly[i];
        if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
      }
      return c;
    },
    clearOf([x, y]: V2, r: number): boolean {
      const r2 = r * r;
      for (let row = cy(y - r); row <= cy(y + r); row++) {
        for (let col = cx(x - r); col <= cx(x + r); col++) {
          const list = cells.get(row * nx + col);
          if (!list) continue;
          for (const i of list) {
            const [ax, ay] = poly[i], [bx, by] = poly[(i + 1) % poly.length];
            const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy || 1;
            const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / l2));
            const px = x - ax - t * dx, py = y - ay - t * dy;
            if (!(px * px + py * py > r2)) return false;
          }
        }
      }
      return true;
    },
  };
}

/**
 * Closest point on 2D triangle `(a, b, c)` to query point `p`, returning
 * squared 2D distance and clamped non-negative barycentric weights summing to 1.
 */
function closestBary2D(p: V2, a: V2, b: V2, c: V2): { d2: number; w: [number, number, number] } {
  const abx = b[0] - a[0], aby = b[1] - a[1];
  const acx = c[0] - a[0], acy = c[1] - a[1];
  const apx = p[0] - a[0], apy = p[1] - a[1];
  const d1 = abx * apx + aby * apy;
  const d2 = acx * apx + acy * apy;
  if (d1 <= 0 && d2 <= 0) return { d2: apx * apx + apy * apy, w: [1, 0, 0] };

  const bpx = p[0] - b[0], bpy = p[1] - b[1];
  const d3 = abx * bpx + aby * bpy;
  const d4 = acx * bpx + acy * bpy;
  if (d3 >= 0 && d4 <= d3) return { d2: bpx * bpx + bpy * bpy, w: [0, 1, 0] };

  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    const v = d1 / (d1 - d3 || 1);
    const qx = a[0] + v * abx - p[0], qy = a[1] + v * aby - p[1];
    return { d2: qx * qx + qy * qy, w: [1 - v, v, 0] };
  }

  const cpx = p[0] - c[0], cpy = p[1] - c[1];
  const d5 = abx * cpx + aby * cpy;
  const d6 = acx * cpx + acy * cpy;
  if (d6 >= 0 && d5 <= d6) return { d2: cpx * cpx + cpy * cpy, w: [0, 0, 1] };

  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    const w = d2 / (d2 - d6 || 1);
    const qx = a[0] + w * acx - p[0], qy = a[1] + w * acy - p[1];
    return { d2: qx * qx + qy * qy, w: [1 - w, 0, w] };
  }

  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const w = (d4 - d3) / ((d4 - d3) + (d5 - d6) || 1);
    const qx = b[0] + w * (c[0] - b[0]) - p[0], qy = b[1] + w * (c[1] - b[1]) - p[1];
    return { d2: qx * qx + qy * qy, w: [0, 1 - w, w] };
  }

  const denom = 1 / (va + vb + vc || 1);
  const v = vb * denom, w = vc * denom;
  return { d2: 0, w: [1 - v - w, v, w] };
}

/** Builds a fast 2D triangle locator over `uv`/`tris` with exact nearest-triangle fallback. */
function buildTriLocator(uv: V2[], tris: number[]) {
  const nT = tris.length / 3;
  let minU = Infinity, minV = Infinity, maxU = -Infinity, maxV = -Infinity;
  for (const [u, v] of uv) {
    if (u < minU) minU = u;
    if (v < minV) minV = v;
    if (u > maxU) maxU = u;
    if (v > maxV) maxV = v;
  }
  const span = Math.max(maxU - minU, maxV - minV, 1e-4);
  const cell = Math.max(0.02, span / 24);
  const nx = Math.max(1, Math.ceil((maxU - minU) / cell) + 1);
  const ny = Math.max(1, Math.ceil((maxV - minV) / cell) + 1);
  const cx = (u: number) => Math.min(nx - 1, Math.max(0, Math.floor((u - minU) / cell)));
  const cy = (v: number) => Math.min(ny - 1, Math.max(0, Math.floor((v - minV) / cell)));
  const grid = new Map<number, number[]>();
  for (let t = 0; t < nT; t++) {
    const a = uv[tris[3 * t]], b = uv[tris[3 * t + 1]], c = uv[tris[3 * t + 2]];
    const c0 = cx(Math.min(a[0], b[0], c[0])), c1 = cx(Math.max(a[0], b[0], c[0]));
    const r0 = cy(Math.min(a[1], b[1], c[1])), r1 = cy(Math.max(a[1], b[1], c[1]));
    for (let r = r0; r <= r1; r++) {
      for (let col = c0; col <= c1; col++) {
        const k = r * nx + col;
        let list = grid.get(k);
        if (!list) grid.set(k, (list = []));
        list.push(t);
      }
    }
  }
  return (p: V2): { t: number; w: [number, number, number] } => {
    const list = grid.get(cy(p[1]) * nx + cx(p[0]));
    if (list) {
      for (const t of list) {
        const a = uv[tris[3 * t]], b = uv[tris[3 * t + 1]], c = uv[tris[3 * t + 2]];
        const det = (b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1]);
        if (Math.abs(det) < 1e-16) continue;
        const w1 = ((p[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (p[1] - a[1])) / det;
        const w2 = ((b[0] - a[0]) * (p[1] - a[1]) - (p[0] - a[0]) * (b[1] - a[1])) / det;
        const w0 = 1 - w1 - w2;
        if (w0 >= -1e-6 && w1 >= -1e-6 && w2 >= -1e-6) {
          const c0 = Math.max(0, w0), c1 = Math.max(0, w1), c2 = Math.max(0, w2);
          const s = c0 + c1 + c2 || 1;
          return { t, w: [c0 / s, c1 / s, c2 / s] };
        }
      }
    }
    // Nearest coarse triangle fallback (floating-point tolerance near boundary edges).
    let bestT = 0, bestD2 = Infinity;
    let bestW: [number, number, number] = [1, 0, 0];
    for (let t = 0; t < nT; t++) {
      const res = closestBary2D(p, uv[tris[3 * t]], uv[tris[3 * t + 1]], uv[tris[3 * t + 2]]);
      if (res.d2 < bestD2) {
        bestD2 = res.d2;
        bestT = t;
        bestW = res.w;
        if (bestD2 === 0) break;
      }
    }
    return { t: bestT, w: bestW };
  };
}

/** Solves three rows [a, b, c | r] for x with a*x0 + b*x1 + c*x2 = r; null if singular. */
function solve3(rows: number[][]): number[] | null {
  const m = rows.map((r) => r.slice());
  for (let c = 0; c < 3; c++) {
    let piv = c;
    for (let r = c + 1; r < 3; r++) if (Math.abs(m[r][c]) > Math.abs(m[piv][c])) piv = r;
    if (Math.abs(m[piv][c]) < 1e-12) return null;
    [m[c], m[piv]] = [m[piv], m[c]];
    for (let r = 0; r < 3; r++) {
      if (r === c) continue;
      const f = m[r][c] / m[c][c];
      for (let k = c; k < 4; k++) m[r][k] -= f * m[c][k];
    }
  }
  return [m[0][3] / m[0][0], m[1][3] / m[1][1], m[2][3] / m[2][2]];
}

/**
 * Carries `FlatPiece.edgeEase` (per coarse triangle corner) onto the remeshed
 * triangles by solving each coarse triangle's symmetric directional ease tensor
 * `e(d) = d·M·d` and evaluating it along each remeshed edge direction.
 */
function carryEase(
  coarse: FlatPiece,
  locate: ReturnType<typeof buildTriLocator>,
  uv: V2[],
  tris: number[],
): number[] | undefined {
  const ease = coarse.edgeEase;
  if (!ease) return undefined;
  const ft = coarse.tris, fu = coarse.uv;
  const out = new Array<number>(tris.length).fill(0);
  let any = false;
  for (let t = 0; t < tris.length; t += 3) {
    const i0 = tris[t], i1 = tris[t + 1], i2 = tris[t + 2];
    const { t: f } = locate([(uv[i0][0] + uv[i1][0] + uv[i2][0]) / 3, (uv[i0][1] + uv[i1][1] + uv[i2][1]) / 3]);
    const e0 = ease[3 * f], e1 = ease[3 * f + 1], e2 = ease[3 * f + 2];
    if (!(e0 > 0 || e1 > 0 || e2 > 0)) continue;
    const ids = [ft[3 * f], ft[3 * f + 1], ft[3 * f + 2]];
    const e = [e0, e1, e2];
    const rows: number[][] = [];
    for (let j = 0; j < 3; j++) {
      const a = fu[ids[j]], b = fu[ids[(j + 1) % 3]];
      const dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy || 1e-18;
      rows.push([(dx * dx) / l2, (2 * dx * dy) / l2, (dy * dy) / l2, e[j]]);
    }
    const M = solve3(rows);
    if (!M) continue;
    const maxE = Math.max(e0, e1, e2);
    const c3 = [i0, i1, i2];
    for (let j = 0; j < 3; j++) {
      const a = uv[c3[j]], b = uv[c3[(j + 1) % 3]];
      const dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy;
      if (l2 < 1e-24) continue;
      const v = Math.min(maxE, Math.max(0, (M[0] * dx * dx + 2 * M[1] * dx * dy + M[2] * dy * dy) / l2));
      if (v > 0) { out[t + j] = v; any = true; }
    }
  }
  return any ? out : undefined;
}

/**
 * Remeshes the interior of a flattened 2D panel at target edge length `step`
 * (default 11 mm) using a 60° equilateral lattice + constrained Delaunay,
 * keeping every boundary / outline / dart vertex fixed in place (same `uv`,
 * shell `id`, and 3D position) and lifting new interior vertices back to 3D via
 * barycentric interpolation on the coarse panel triangles.
 */
export function remeshFlatPanel(
  flat: FlatPiece,
  shellPoints: number[][],
  opts?: { step?: number },
): RemeshedPanel {
  const step = opts?.step ?? DEFAULT_SLEEVE_REMESH_STEP;
  const fallback = (): RemeshedPanel => ({
    flat,
    points3d: flat.points.map((g) => (g >= 0 && shellPoints[g] ? shellPoints[g].slice() : [0, 0, 0])),
  });
  if (flat.outline.length < 3 || flat.tris.length < 3 || !(step > 1e-4)) return fallback();

  // 1. Collect all fixed boundary vertices (outline + any interior dart loops).
  const oldToNew = new Map<number, number>();
  const uv: V2[] = [];
  const points: number[] = [];
  const points3d: number[][] = [];
  const addFixed = (oldIdx: number): number => {
    const existing = oldToNew.get(oldIdx);
    if (existing !== undefined) return existing;
    const id = uv.length;
    oldToNew.set(oldIdx, id);
    uv.push([flat.uv[oldIdx][0], flat.uv[oldIdx][1]]);
    const g = flat.points[oldIdx];
    points.push(g);
    points3d.push(g >= 0 && shellPoints[g] ? shellPoints[g].slice() : [0, 0, 0]);
    return id;
  };

  const outline = flat.outline.map(addFixed);
  const darts = flat.darts?.map((loop) => loop.map(addFixed));

  // Build constrained edge list for outline and every interior dart loop.
  const constraints: [number, number][] = [];
  const seenConstraint = new Set<string>();
  const pushConstraint = (a: number, b: number) => {
    if (a === b) return;
    const key = a < b ? `${a},${b}` : `${b},${a}`;
    if (seenConstraint.has(key)) return;
    seenConstraint.add(key);
    constraints.push([a, b]);
  };
  for (let i = 0; i < outline.length; i++) pushConstraint(outline[i], outline[(i + 1) % outline.length]);
  if (darts) {
    for (const loop of darts) {
      for (let i = 0; i < loop.length; i++) pushConstraint(loop[i], loop[(i + 1) % loop.length]);
    }
  }
  const fixedCount = uv.length;

  // 2. Build polygon spatial indices & coarse 2D->3D barycentric locator.
  const outlinePoly = outline.map((i) => uv[i]);
  const outlineIdx = polyIndex(outlinePoly, 2 * step);
  const holeIndices = (darts ?? []).map((loop) => polyIndex(loop.map((i) => uv[i]), 2 * step));
  const inHole = (p: V2) => holeIndices.some((h) => h.inside(p));
  const locate = buildTriLocator(flat.uv, flat.tris);

  const liftTo3D = (p: V2): number[] => {
    const { t, w } = locate(p);
    const p0 = shellPoints[flat.points[flat.tris[3 * t]]];
    const p1 = shellPoints[flat.points[flat.tris[3 * t + 1]]];
    const p2 = shellPoints[flat.points[flat.tris[3 * t + 2]]];
    return [
      w[0] * p0[0] + w[1] * p1[0] + w[2] * p2[0],
      w[0] * p0[1] + w[1] * p1[1] + w[2] * p2[1],
      w[0] * p0[2] + w[1] * p1[2] + w[2] * p2[2],
    ];
  };

  // 3. Populate interior 60° equilateral triangular lattice.
  let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
  for (const [u, v] of outlinePoly) {
    if (u < minU) minU = u;
    if (u > maxU) maxU = u;
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
  }
  const dv = (step * Math.sqrt(3)) / 2;
  const clearance = step * BOUNDARY_CLEARANCE;
  for (let row = 0, v = minV + dv / 2; v < maxV; v += dv, row++) {
    for (let u = minU + (row % 2 ? step / 2 : 0); u < maxU; u += step) {
      const p: V2 = [u, v];
      if (
        outlineIdx.inside(p)
        && outlineIdx.clearOf(p, clearance)
        && !inHole(p)
        && holeIndices.every((h) => h.clearOf(p, clearance))
      ) {
        uv.push(p);
        points.push(-1);
        points3d.push(liftTo3D(p));
      }
    }
  }

  // 4. Constrained Delaunay triangulation, clipped to outline & outside darts, wound CCW.
  const all = delaunay(uv, constraints);
  const rawTris: number[] = [];
  for (let t = 0; t < all.length; t += 3) {
    const a = all[t], b = all[t + 1], c = all[t + 2];
    const cx = (uv[a][0] + uv[b][0] + uv[c][0]) / 3;
    const cy = (uv[a][1] + uv[b][1] + uv[c][1]) / 3;
    if (!outlineIdx.inside([cx, cy]) || inHole([cx, cy])) continue;
    const cross = (uv[b][0] - uv[a][0]) * (uv[c][1] - uv[a][1]) - (uv[c][0] - uv[a][0]) * (uv[b][1] - uv[a][1]);
    if (Math.abs(cross) / 2 < 1e-10) continue;
    if (cross > 0) rawTris.push(a, b, c);
    else rawTris.push(a, c, b);
  }
  if (rawTris.length < 3) return fallback();

  // 5. Compact out any unreferenced interior vertices (keeps every fixed vertex intact).
  const used = new Uint8Array(uv.length);
  for (let i = 0; i < fixedCount; i++) used[i] = 1;
  for (let i = 0; i < rawTris.length; i++) used[rawTris[i]] = 1;
  const remap = new Int32Array(uv.length).fill(-1);
  const outUv: V2[] = [];
  const outPoints: number[] = [];
  const outPoints3d: number[][] = [];
  for (let i = 0; i < uv.length; i++) {
    if (!used[i]) continue;
    remap[i] = outUv.length;
    outUv.push(uv[i]);
    outPoints.push(points[i]);
    outPoints3d.push(points3d[i]);
  }
  const tris = rawTris.map((i) => remap[i]);
  const edgeEase = carryEase(flat, locate, outUv, tris);

  return {
    flat: {
      ...flat,
      points: outPoints,
      uv: outUv,
      tris,
      outline,
      ...(darts ? { darts } : {}),
      ...(edgeEase ? { edgeEase } : {}),
    },
    points3d: outPoints3d,
  };
}

/**
 * Exact mirror image of a remeshed panel across the body's middle (`x = 0` in 3D,
 * `u -> -u` in 2D), with reversed triangle and loop winding so both 2D and 3D
 * orientations remain outward / CCW and L/R sleeve pairs stay bit-for-bit mirrored.
 */
export function mirrorRemeshedPanel(
  src: RemeshedPanel,
  mirrorName: string,
  mirroredPoints: number[],
  shellPoints: number[][],
): RemeshedPanel {
  const { flat, points3d } = src;
  const tris: number[] = [];
  for (let t = 0; t < flat.tris.length; t += 3) {
    tris.push(flat.tris[t], flat.tris[t + 2], flat.tris[t + 1]);
  }
  const edgeEase = flat.edgeEase
    ? flat.tris.map((_, c) => flat.edgeEase![c - (c % 3) + 2 - (c % 3)])
    : undefined;
  const points = flat.points.map((g) => (g >= 0 ? mirroredPoints[g] : -1));
  const mirrored3d = points.map((g, i) => {
    if (g >= 0 && shellPoints[g]) return shellPoints[g].slice();
    const p = points3d[i];
    return [p[0] === 0 ? 0 : -p[0], p[1], p[2]];
  });
  return {
    flat: {
      ...flat,
      name: mirrorName,
      points,
      uv: flat.uv.map(([u, v]) => [u === 0 ? 0 : -u, v] as V2),
      tris,
      outline: flat.outline.slice().reverse(),
      ...(flat.darts ? { darts: flat.darts.map((l) => l.slice().reverse()) } : {}),
      ...(edgeEase ? { edgeEase } : {}),
    },
    points3d: mirrored3d,
  };
}

/**
 * Signed distance to a closed mesh (Z-up points, outward triangles) on a
 * regular grid, everywhere on it: exact within a band of the surface, then
 * carried out (and in) by fast sweeping, signed by flood fill from the
 * grid's edge. What a garment is modelled off (garmentShell): the surface
 * at the garment's ease from the form, at any distance, a full skirt's too.
 *
 * One grid per part of the form, unioned by taking the least: built over
 * all the parts' triangles at once, a part inside another (the top of an arm
 * inside the torso) read as outside there, and grew a surface inside the body.
 */

import { closestOnTri } from './clothColliders';

export interface Grid {
  min: number[];
  h: number;
  dims: [number, number, number];
}

const BAND_CELLS = 2;

export function gridOver(lo: number[], hi: number[], h: number): Grid {
  const dims = [0, 1, 2].map((a) => Math.max(2, Math.ceil((hi[a] - lo[a]) / h) + 1)) as [number, number, number];
  const min = lo.slice();
  if (Math.abs(lo[0] + hi[0]) < 1e-6) {
    if (dims[0] % 2 === 0) dims[0]++;
    min[0] = -((dims[0] - 1) * h) / 2;
  }
  return { min, h, dims };
}

export const gridPoint = (g: Grid, i: number, j: number, k: number) => [g.min[0] + i * g.h, g.min[1] + j * g.h, g.min[2] + k * g.h];

/** Signed distance on the grid (negative inside), for one closed mesh. */
export function meshSdf(g: Grid, points: number[][], tris: ArrayLike<number>, band = 0, near?: Int32Array, unsignedOnly = false): Float32Array {
  const dims = g.dims, nx = dims[0], ny = dims[1], nz = dims[2], h = g.h, invH = 1 / h, N = nx * ny * nz, nyNx = nx * ny;
  // Exact out to `band` (metres) at least, two cells at least: past it the
  // distance is swept out cell by cell, which reads long off the axes by a
  // share of the way, so a surface a fixed distance off (a garment's ease)
  // moved as the grid was made finer.
  const BAND = Math.max(BAND_CELLS, Math.ceil(band * invH));
  const gMin0 = g.min[0], gMin1 = g.min[1], gMin2 = g.min[2];
  const d = new Float32Array(N).fill(Infinity);
  const align = new Float32Array(N);
  const fixed = new Uint8Array(N);
  const bandDist = BAND * h, bandDist2 = bandDist * bandDist;
  for (let t = 0, triIdx = 0; t < tris.length; t += 3, triIdx++) {
    const a = points[tris[t]], b = points[tris[t + 1]], c = points[tris[t + 2]];
    const ax0 = a[0], ay0 = a[1], az0 = a[2];
    const bx0 = b[0], by0 = b[1], bz0 = b[2];
    const cx0 = c[0], cy0 = c[1], cz0 = c[2];
    const abx = bx0 - ax0, aby = by0 - ay0, abz = bz0 - az0;
    const acx = cx0 - ax0, acy = cy0 - ay0, acz = cz0 - az0;
    const bcx = cx0 - bx0, bcy = cy0 - by0, bcz = cz0 - bz0;
    const n0 = aby * acz - abz * acy;
    const n1 = abz * acx - abx * acz;
    const n2 = abx * acy - aby * acx;
    const nl = Math.sqrt(n0 * n0 + n1 * n1 + n2 * n2) || 1e-12;
    const planeBound = bandDist * nl;
    const absN0 = n0 < 0 ? -n0 : n0;
    const invN0 = absN0 > 1e-15 ? 1 / n0 : 0;
    const slabHalfX = absN0 > 1e-15 ? planeBound / absN0 : Infinity;
    let minX = ax0 < bx0 ? ax0 : bx0; if (cx0 < minX) minX = cx0;
    let maxX = ax0 > bx0 ? ax0 : bx0; if (cx0 > maxX) maxX = cx0;
    let minY = ay0 < by0 ? ay0 : by0; if (cy0 < minY) minY = cy0;
    let maxY = ay0 > by0 ? ay0 : by0; if (cy0 > maxY) maxY = cy0;
    let minZ = az0 < bz0 ? az0 : bz0; if (cz0 < minZ) minZ = cz0;
    let maxZ = az0 > bz0 ? az0 : bz0; if (cz0 > maxZ) maxZ = cz0;
    const lo0 = Math.max(0, Math.floor((minX - gMin0) * invH) - BAND);
    const hi0 = Math.min(nx - 1, Math.ceil((maxX - gMin0) * invH) + BAND);
    const lo1 = Math.max(0, Math.floor((minY - gMin1) * invH) - BAND);
    const hi1 = Math.min(ny - 1, Math.ceil((maxY - gMin1) * invH) + BAND);
    const lo2 = Math.max(0, Math.floor((minZ - gMin2) * invH) - BAND);
    const hi2 = Math.min(nz - 1, Math.ceil((maxZ - gMin2) * invH) + BAND);
    // Only the cells within the band of the triangle's bounding ball, row by
    // row: what its box holds past that is farther than the band from any of
    // it (most of a small triangle's box: a ball is half its box).
    const ox = (ax0 + bx0 + cx0) / 3, oy = (ay0 + by0 + cy0) / 3, oz = (az0 + bz0 + cz0) / 3;
    const dax = ax0 - ox, day = ay0 - oy, daz = az0 - oz;
    const dbx = bx0 - ox, dby = by0 - oy, dbz = bz0 - oz;
    const dcx = cx0 - ox, dcy = cy0 - oy, dcz = cz0 - oz;
    const rad = Math.sqrt(Math.max(dax * dax + day * day + daz * daz, dbx * dbx + dby * dby + dbz * dbz, dcx * dcx + dcy * dcy + dcz * dcz));
    const reach2 = (bandDist + rad) * (bandDist + rad) * (1 + 1e-9) + 1e-18;
    for (let k = lo2; k <= hi2; k++) {
      const pz = gMin2 + k * h, kOff = k * nyNx, apz = pz - az0, dzA = apz * n2, rz2 = (pz - oz) * (pz - oz);
      if (rz2 > reach2) continue;
      const bpz = pz - bz0, cpz = pz - cz0;
      for (let j = lo1; j <= hi1; j++) {
        const py = gMin1 + j * h, jkOff = kOff + j * nx, apy = py - ay0, dyzA = apy * n1 + dzA;
        const left = reach2 - rz2 - (py - oy) * (py - oy);
        if (left < 0) continue;
        let i0: number, i1: number;
        const half = Math.sqrt(left);
        i0 = Math.max(lo0, Math.floor((ox - half - gMin0) * invH));
        i1 = Math.min(hi0, Math.ceil((ox + half - gMin0) * invH));
        if (invN0 !== 0) {
          const xMid = ax0 - dyzA * invN0;
          const s0 = Math.floor((xMid - slabHalfX - gMin0) * invH);
          const s1 = Math.ceil((xMid + slabHalfX - gMin0) * invH);
          if (s0 > i0) i0 = s0;
          if (s1 < i1) i1 = s1;
          if (i0 > i1) continue;
        } else if (dyzA > planeBound || dyzA < -planeBound) {
          continue;
        }
        const bpy = py - by0, cpy = py - cy0;
        const d1yz = aby * apy + abz * apz, d2yz = acy * apy + acz * apz;
        const d3yz = aby * bpy + abz * bpz, d4yz = acy * bpy + acz * bpz;
        const d5yz = aby * cpy + abz * cpz, d6yz = acy * cpy + acz * cpz;
        for (let i = i0; i <= i1; i++) {
          const px = gMin0 + i * h;
          const apx = px - ax0;
          const pDist = apx * n0 + dyzA;
          if (pDist > planeBound || pDist < -planeBound) continue;
          const idx = jkOff + i;
          const curSigned = d[idx];
          const cur = curSigned < 0 ? -curSigned : curSigned;
          let maxD2 = bandDist2;
          if (cur < 1e30) {
            const maxD = cur * 1.0002 + 2e-6;
            const absPDist = pDist < 0 ? -pDist : pDist;
            if (absPDist > maxD * nl) continue;
            const md2 = maxD * maxD;
            if (md2 < maxD2) maxD2 = md2;
          }
          let dx: number, dy: number, dz: number;
          const d1 = abx * apx + d1yz, d2 = acx * apx + d2yz;
          if (d1 <= 0 && d2 <= 0) {
            dx = apx; dy = apy; dz = apz;
          } else {
            const bpx = px - bx0;
            const d3 = abx * bpx + d3yz, d4 = acx * bpx + d4yz;
            if (d3 >= 0 && d4 <= d3) {
              dx = bpx; dy = bpy; dz = bpz;
            } else {
              const vc = d1 * d4 - d3 * d2;
              if (vc <= 0 && d1 >= 0 && d3 <= 0) {
                const v = d1 / (d1 - d3);
                dx = apx - v * abx; dy = apy - v * aby; dz = apz - v * abz;
              } else {
                const cpx = px - cx0;
                const d5 = abx * cpx + d5yz, d6 = acx * cpx + d6yz;
                if (d6 >= 0 && d5 <= d6) {
                  dx = cpx; dy = cpy; dz = cpz;
                } else {
                  const vb = d5 * d2 - d1 * d6;
                  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
                    const w = d2 / (d2 - d6);
                    dx = apx - w * acx; dy = apy - w * acy; dz = apz - w * acz;
                  } else {
                    const va = d3 * d6 - d5 * d4;
                    if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
                      const w = (d4 - d3) / (d4 - d3 + (d5 - d6));
                      dx = bpx - w * bcx; dy = bpy - w * bcy; dz = bpz - w * bcz;
                    } else {
                      const den = 1 / (va + vb + vc), v = vb * den, w = vc * den;
                      dx = apx - abx * v - acx * w; dy = apy - aby * v - acy * w; dz = apz - abz * v - acz * w;
                    }
                  }
                }
              }
            }
          }
          const dist2 = dx * dx + dy * dy + dz * dz;
          if (dist2 > maxD2) continue;
          const dist = Math.sqrt(dist2);
          const side = dx * n0 + dy * n1 + dz * n2;
          // Where two faces are as near (their shared edge), the one facing the point most squarely decides the side.
          const facing = (side < 0 ? -side : side) / (nl * (dist > 1e-12 ? dist : 1e-12));
          const tie = Math.abs(dist - cur) <= 1e-6 + 1e-4 * dist;
          if ((dist < cur && !tie) || (tie && facing > align[idx])) {
            d[idx] = side < 0 ? -dist : dist;
            align[idx] = facing;
            fixed[idx] = 1;
            if (near) near[idx] = triIdx;
          }
        }
      }
    }
  }
  if (unsignedOnly) return d;
  // Outside: reachable from the grid's edge without crossing the band's
  // inside. The flood carries on through band cells clearly outside (by
  // their nearest face), not only through the cells beyond the band: stopped
  // at the band, air reached only through a gap of a few cells (a hollow's
  // narrow mouth) read as inside the body.
  const skin = 0.5 * h;
  const outside = new Uint8Array(N);
  const stack = new Int32Array(N);
  let sp = 0;
  for (let k = 0; k < nz; k++) {
    const kEdge = k === 0 || k === nz - 1, kOff = k * nyNx;
    for (let j = 0; j < ny; j++) {
      const jkEdge = kEdge || j === 0 || j === ny - 1, jkOff = kOff + j * nx;
      if (jkEdge) {
        for (let i = 0; i < nx; i++) {
          const idx = jkOff + i;
          if (!outside[idx] && !(fixed[idx] && d[idx] < 0)) { outside[idx] = 1; if (!fixed[idx] || d[idx] >= skin) stack[sp++] = idx; }
        }
      } else {
        const i0 = jkOff;
        if (!outside[i0] && !(fixed[i0] && d[i0] < 0)) { outside[i0] = 1; if (!fixed[i0] || d[i0] >= skin) stack[sp++] = i0; }
        const i1 = jkOff + nx - 1;
        if (!outside[i1] && !(fixed[i1] && d[i1] < 0)) { outside[i1] = 1; if (!fixed[i1] || d[i1] >= skin) stack[sp++] = i1; }
      }
    }
  }
  while (sp > 0) {
    const idx = stack[--sp];
    const k = (idx / nyNx) | 0;
    const rem = idx - k * nyNx;
    const j = (rem / nx) | 0;
    const i = rem - j * nx;
    if (i > 0) { const ni = idx - 1; if (!outside[ni] && !(fixed[ni] && d[ni] < 0)) { outside[ni] = 1; if (!fixed[ni] || d[ni] >= skin) stack[sp++] = ni; } }
    if (i < nx - 1) { const ni = idx + 1; if (!outside[ni] && !(fixed[ni] && d[ni] < 0)) { outside[ni] = 1; if (!fixed[ni] || d[ni] >= skin) stack[sp++] = ni; } }
    if (j > 0) { const ni = idx - nx; if (!outside[ni] && !(fixed[ni] && d[ni] < 0)) { outside[ni] = 1; if (!fixed[ni] || d[ni] >= skin) stack[sp++] = ni; } }
    if (j < ny - 1) { const ni = idx + nx; if (!outside[ni] && !(fixed[ni] && d[ni] < 0)) { outside[ni] = 1; if (!fixed[ni] || d[ni] >= skin) stack[sp++] = ni; } }
    if (k > 0) { const ni = idx - nyNx; if (!outside[ni] && !(fixed[ni] && d[ni] < 0)) { outside[ni] = 1; if (!fixed[ni] || d[ni] >= skin) stack[sp++] = ni; } }
    if (k < nz - 1) { const ni = idx + nyNx; if (!outside[ni] && !(fixed[ni] && d[ni] < 0)) { outside[ni] = 1; if (!fixed[ni] || d[ni] >= skin) stack[sp++] = ni; } }
  }
  // Unsigned distance beyond the band, by fast sweeping, from the band's.
  const u = new Float32Array(N);
  for (let idx = 0; idx < N; idx++) u[idx] = fixed[idx] ? Math.abs(d[idx]) : 1e9;
  sweepDistance(g, u, fixed);
  for (let idx = 0; idx < N; idx++) if (!fixed[idx]) d[idx] = outside[idx] ? u[idx] : -u[idx];
  return d;
}

/**
 * Distance out from the cells marked `fixed` (whose values in `u` are their
 * own distances) to every other cell, by fast sweeping (Zhao, 2005): the
 * cells not fixed should hold 1e9.
 */
function sweepDistance(
  g: Grid,
  u: Float32Array,
  fixed: Uint8Array,
  iMin = 0,
  iMax = g.dims[0] - 1,
  jMin = 0,
  jMax = g.dims[1] - 1,
  kMin = 0,
  kMax = g.dims[2] - 1,
): void {
  const [nx, ny, nz] = g.dims, h = g.h, h2 = h * h, twoH2 = 2 * h2, nyNx = nx * ny;
  const nx1 = nx - 1, ny1 = ny - 1, nz1 = nz - 1;
  for (let pass = 0; pass < 2; pass++) {
    for (let dir = 0; dir < 8; dir++) {
      const di = dir & 1 ? -1 : 1, dj = dir & 2 ? -1 : 1, dk = dir & 4 ? -1 : 1;
      const kStart = dk > 0 ? kMin : kMax, jStart = dj > 0 ? jMin : jMax, iStart = di > 0 ? iMin : iMax;
      for (let k = kStart; k >= kMin && k <= kMax; k += dk) {
        const kOff = k * nyNx, hasKm = k > 0, hasKp = k < nz1;
        for (let j = jStart; j >= jMin && j <= jMax; j += dj) {
          const jkOff = kOff + j * nx, hasJm = j > 0, hasJp = j < ny1;
          for (let i = iStart; i >= iMin && i <= iMax; i += di) {
            const idx = jkOff + i;
            if (fixed[idx]) continue;
            const am = i > 0 ? u[idx - 1] : 1e9, ap = i < nx1 ? u[idx + 1] : 1e9;
            const a = am < ap ? am : ap;
            const bm = hasJm ? u[idx - nx] : 1e9, bp = hasJp ? u[idx + nx] : 1e9;
            const b = bm < bp ? bm : bp;
            const cm = hasKm ? u[idx - nyNx] : 1e9, cp = hasKp ? u[idx + nyNx] : 1e9;
            const c = cm < cp ? cm : cp;
            let x0 = a, x1 = b, x2 = c, tmp;
            if (x0 > x1) { tmp = x0; x0 = x1; x1 = tmp; }
            if (x1 > x2) { tmp = x1; x1 = x2; x2 = tmp; }
            if (x0 > x1) { tmp = x0; x0 = x1; x1 = tmp; }
            const cur = u[idx];
            if (x0 >= cur || x0 >= 1e9) continue;
            let v = x0 + h;
            if (v > x1) {
              const d01 = x0 - x1;
              const disc2 = twoH2 - d01 * d01;
              v = 0.5 * (x0 + x1 + (disc2 > 0 ? Math.sqrt(disc2) : 0));
              if (v > x2) {
                const s = x0 + x1 + x2, s2 = x0 * x0 + x1 * x1 + x2 * x2;
                const disc3 = s * s - 3 * (s2 - h2);
                v = (s + (disc3 > 0 ? Math.sqrt(disc3) : 0)) / 3;
              }
            }
            if (v < cur) u[idx] = v;
          }
        }
      }
    }
  }
}

/**
 * The distance to a shape closed by a ball of radius r (in place): the shape
 * with every hollow the ball cannot reach the bottom of filled, as cloth
 * stretched over it spans the dip between two muscles rather than following
 * it down. Its bumps are left as they are. The shape grown by r, then shrunk
 * by r: where d >= r, the distance is as it was; within, it is r less the
 * distance in to the grown shape's surface.
 */
export function closeSdf(g: Grid, d: Float32Array, r: number): void {
  if (r <= 0) return;
  const [nx, ny, nz] = g.dims;
  const N = d.length, h = g.h, nyNx = nx * ny;
  const u = new Float32Array(N).fill(1e9);
  const fixed = new Uint8Array(N);
  // Seeded at the grown surface to within a cell, from the distance itself.
  // Restrict sweeping to the tight bounding box of unfixed (d <= thresh) cells.
  const thresh = r - 1.5 * h;
  let iLo = nx, iHi = -1, jLo = ny, jHi = -1, kLo = nz, kHi = -1;
  let idx = 0;
  for (let k = 0; k < nz; k++) {
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++, idx++) {
        const dv = d[idx];
        if (dv >= r) { u[idx] = 0; fixed[idx] = 1; }
        else if (dv > thresh) { u[idx] = r - dv; fixed[idx] = 1; }
        else {
          if (i < iLo) iLo = i; if (i > iHi) iHi = i;
          if (j < jLo) jLo = j; if (j > jHi) jHi = j;
          if (k < kLo) kLo = k; if (k > kHi) kHi = k;
        }
      }
    }
  }
  if (iLo <= iHi) {
    sweepDistance(g, u, fixed, iLo, iHi, jLo, jHi, kLo, kHi);
    for (let k = kLo; k <= kHi; k++) {
      const kOff = k * nyNx;
      for (let j = jLo; j <= jHi; j++) {
        const jkOff = kOff + j * nx;
        for (let i = iLo; i <= iHi; i++) {
          const p = jkOff + i;
          if (d[p] < r) d[p] = r - u[p];
        }
      }
    }
  }
}

/** Zero-allocation trilinear value of a grid field at (px, py, pz) (clamped to the grid). */
export function sampleGridXYZ(g: Grid, f: Float32Array, px: number, py: number, pz: number): number {
  const dims = g.dims, nx = dims[0], ny = dims[1], nz = dims[2], min = g.min, invH = 1 / g.h;
  let fx = (px - min[0]) * invH;
  if (fx < 0) fx = 0; else if (fx > nx - 1.0001) fx = nx - 1.0001;
  let fy = (py - min[1]) * invH;
  if (fy < 0) fy = 0; else if (fy > ny - 1.0001) fy = ny - 1.0001;
  let fz = (pz - min[2]) * invH;
  if (fz < 0) fz = 0; else if (fz > nz - 1.0001) fz = nz - 1.0001;
  const i = fx | 0, j = fy | 0, k = fz | 0, a = fx - i, b = fy - j, c = fz - k;
  const sy = nx, sz = nx * ny, o = k * sz + j * sy + i;
  const f000 = f[o], f100 = f[o + 1], f010 = f[o + sy], f110 = f[o + sy + 1];
  const f001 = f[o + sz], f101 = f[o + sz + 1], f011 = f[o + sz + sy], f111 = f[o + sz + sy + 1];
  const x00 = f000 + (f100 - f000) * a, x10 = f010 + (f110 - f010) * a;
  const x01 = f001 + (f101 - f001) * a, x11 = f011 + (f111 - f011) * a;
  const y0 = x00 + (x10 - x00) * b, y1 = x01 + (x11 - x01) * b;
  return y0 + (y1 - y0) * c;
}

/** Trilinear value of a grid field at p (clamped to the grid). */
export function sampleGrid(g: Grid, f: Float32Array, p: number[]): number {
  return sampleGridXYZ(g, f, p[0], p[1], p[2]);
}

/**
 * meshSdf worked only within a box of the grid (from `lo` to `hi`, which
 * should hold the mesh and as far round it as its distance matters): past
 * the box, the distance at the nearest point of the box plus the way there,
 * which it is at most. A part's distance is needed only as far as the
 * garment stands off it and blends with its neighbours, and an arm's box is
 * a small share of a gown's grid. Closed by a ball of radius `close`
 * (closeSdf), if given.
 */
export function meshSdfWithin(g: Grid, points: number[][], tris: ArrayLike<number>, lo: number[], hi: number[], close = 0, band = 0, nearOut?: { near?: Int32Array; spanned?: Float32Array }): Float32Array {
  const [nx, ny, nz] = g.dims, h = g.h, invH = 1 / h;
  const a0 = Math.max(0, Math.min(nx - 2, Math.floor((lo[0] - g.min[0]) * invH)));
  const a1 = Math.max(0, Math.min(ny - 2, Math.floor((lo[1] - g.min[1]) * invH)));
  const a2 = Math.max(0, Math.min(nz - 2, Math.floor((lo[2] - g.min[2]) * invH)));
  const b0 = Math.max(a0 + 1, Math.min(nx - 1, Math.ceil((hi[0] - g.min[0]) * invH)));
  const b1 = Math.max(a1 + 1, Math.min(ny - 1, Math.ceil((hi[1] - g.min[1]) * invH)));
  const b2 = Math.max(a2 + 1, Math.min(nz - 1, Math.ceil((hi[2] - g.min[2]) * invH)));
  const sx = b0 - a0 + 1, sy = b1 - a1 + 1, sz = b2 - a2 + 1;
  const sub: Grid = { min: [g.min[0] + a0 * h, g.min[1] + a1 * h, g.min[2] + a2 * h], h, dims: [sx, sy, sz] };
  const near = nearOut ? new Int32Array(sx * sy * sz).fill(-1) : undefined;
  const inner = meshSdf(sub, points, tris, band, near);
  const open = near && close > 0 ? inner.slice() : null;
  closeSdf(sub, inner, close);
  if (nearOut && near) {
    // Each node of the whole grid that lies in the box: the triangle nearest it (-1 past the band).
    const all = new Int32Array(nx * ny * nz).fill(-1);
    for (let k = 0; k < sz; k++) for (let j = 0; j < sy; j++) {
      const src = (k * sy + j) * sx, dst = ((k + a2) * ny + (j + a1)) * nx + a0;
      all.set(near.subarray(src, src + sx), dst);
    }
    nearOut.near = all;
    // How much nearer the closing made each node (a hollow spanned), on the whole grid.
    if (open) {
      const sp = new Float32Array(nx * ny * nz);
      for (let k = 0; k < sz; k++) for (let j = 0; j < sy; j++) for (let i = 0; i < sx; i++) {
        const q = (k * sy + j) * sx + i, dv = open[q] - inner[q];
        if (dv > 0) sp[((k + a2) * ny + (j + a1)) * nx + i + a0] = dv;
      }
      nearOut.spanned = sp;
    }
  }
  if (sx === nx && sy === ny && sz === nz) return inner;
  const out = new Float32Array(nx * ny * nz);
  const nyNx = nx * ny, sySx = sx * sy;
  for (let k = 0; k < nz; k++) {
    const ck = k < a2 ? a2 : k > b2 ? b2 : k;
    const dk = k - ck, dk2 = dk * dk, kOut = k * nyNx, ckOff = (ck - a2) * sySx;
    for (let j = 0; j < ny; j++) {
      const cj = j < a1 ? a1 : j > b1 ? b1 : j;
      const dj = j - cj, djk2 = dk2 + dj * dj, jkOut = kOut + j * nx, cjkOff = ckOff + (cj - a1) * sx;
      for (let i = 0; i < nx; i++) {
        const ci = i < a0 ? a0 : i > b0 ? b0 : i;
        const v = inner[cjkOff + (ci - a0)];
        const di = i - ci;
        const d2 = djk2 + di * di;
        out[jkOut + i] = d2 === 0 ? v : v + h * Math.sqrt(d2);
      }
    }
  }
  return out;
}

/** Pre-pack triangle vertex coordinates into a flat Float64Array (9 floats per triangle: ax,ay,az,bx,by,bz,cx,cy,cz). */
export function packTriangles(points: number[][], tris: ArrayLike<number>): Float64Array {
  const nT = (tris.length / 3) | 0;
  const out = new Float64Array(nT * 9);
  for (let t = 0, s = 0, d = 0; t < nT; t++, s += 3, d += 9) {
    const a = points[tris[s]], b = points[tris[s + 1]], c = points[tris[s + 2]];
    out[d] = a[0]; out[d + 1] = a[1]; out[d + 2] = a[2];
    out[d + 3] = b[0]; out[d + 4] = b[1]; out[d + 5] = b[2];
    out[d + 6] = c[0]; out[d + 7] = c[1]; out[d + 8] = c[2];
  }
  return out;
}

/** Squared distance from (px, py, pz) to packed triangle `t` (Ericson, allocation-free). */
function triDistSqPacked(packed: Float64Array, t: number, px: number, py: number, pz: number): number {
  const o = t * 9;
  const ax = packed[o], ay = packed[o + 1], az = packed[o + 2];
  const bx = packed[o + 3], by = packed[o + 4], bz = packed[o + 5];
  const cx = packed[o + 6], cy = packed[o + 7], cz = packed[o + 8];
  const abx = bx - ax, aby = by - ay, abz = bz - az;
  const acx = cx - ax, acy = cy - ay, acz = cz - az;
  const apx = px - ax, apy = py - ay, apz = pz - az;
  const d1 = abx * apx + aby * apy + abz * apz, d2 = acx * apx + acy * apy + acz * apz;
  if (d1 <= 0 && d2 <= 0) return apx * apx + apy * apy + apz * apz;
  const bpx = px - bx, bpy = py - by, bpz = pz - bz;
  const d3 = abx * bpx + aby * bpy + abz * bpz, d4 = acx * bpx + acy * bpy + acz * bpz;
  if (d3 >= 0 && d4 <= d3) return bpx * bpx + bpy * bpy + bpz * bpz;
  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    const v = d1 / (d1 - d3);
    const dx = apx - v * abx, dy = apy - v * aby, dz = apz - v * abz;
    return dx * dx + dy * dy + dz * dz;
  }
  const cpx = px - cx, cpy = py - cy, cpz = pz - cz;
  const d5 = abx * cpx + aby * cpy + abz * cpz, d6 = acx * cpx + acy * cpy + acz * cpz;
  if (d6 >= 0 && d5 <= d6) return cpx * cpx + cpy * cpy + cpz * cpz;
  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    const w = d2 / (d2 - d6);
    const dx = apx - w * acx, dy = apy - w * acy, dz = apz - w * acz;
    return dx * dx + dy * dy + dz * dz;
  }
  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const w = (d4 - d3) / (d4 - d3 + (d5 - d6));
    const dx = bpx - w * (cx - bx), dy = bpy - w * (cy - by), dz = bpz - w * (cz - bz);
    return dx * dx + dy * dy + dz * dz;
  }
  const den = 1 / (va + vb + vc), v = vb * den, w = vc * den;
  const dx = apx - abx * v - acx * w, dy = apy - aby * v - acy * w, dz = apz - abz * v - acz * w;
  return dx * dx + dy * dy + dz * dz;
}

/** Closest point on packed triangle `t` to (px, py, pz), written to `out` (length >= 3), returning squared distance. */
export function closestOnTriPacked(packed: Float64Array, t: number, px: number, py: number, pz: number, out: Float64Array): number {
  const o = t * 9;
  const ax = packed[o], ay = packed[o + 1], az = packed[o + 2];
  const bx = packed[o + 3], by = packed[o + 4], bz = packed[o + 5];
  const cx = packed[o + 6], cy = packed[o + 7], cz = packed[o + 8];
  const abx = bx - ax, aby = by - ay, abz = bz - az;
  const acx = cx - ax, acy = cy - ay, acz = cz - az;
  const apx = px - ax, apy = py - ay, apz = pz - az;
  const d1 = abx * apx + aby * apy + abz * apz, d2 = acx * apx + acy * apy + acz * apz;
  if (d1 <= 0 && d2 <= 0) { out[0] = ax; out[1] = ay; out[2] = az; return apx * apx + apy * apy + apz * apz; }
  const bpx = px - bx, bpy = py - by, bpz = pz - bz;
  const d3 = abx * bpx + aby * bpy + abz * bpz, d4 = acx * bpx + acy * bpy + acz * bpz;
  if (d3 >= 0 && d4 <= d3) { out[0] = bx; out[1] = by; out[2] = bz; return bpx * bpx + bpy * bpy + bpz * bpz; }
  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    const v = d1 / (d1 - d3);
    const qx = ax + v * abx, qy = ay + v * aby, qz = az + v * abz;
    out[0] = qx; out[1] = qy; out[2] = qz;
    const dx = px - qx, dy = py - qy, dz = pz - qz;
    return dx * dx + dy * dy + dz * dz;
  }
  const cpx = px - cx, cpy = py - cy, cpz = pz - cz;
  const d5 = abx * cpx + aby * cpy + abz * cpz, d6 = acx * cpx + acy * cpy + acz * cpz;
  if (d6 >= 0 && d5 <= d6) { out[0] = cx; out[1] = cy; out[2] = cz; return cpx * cpx + cpy * cpy + cpz * cpz; }
  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    const w = d2 / (d2 - d6);
    const qx = ax + w * acx, qy = ay + w * acy, qz = az + w * acz;
    out[0] = qx; out[1] = qy; out[2] = qz;
    const dx = px - qx, dy = py - qy, dz = pz - qz;
    return dx * dx + dy * dy + dz * dz;
  }
  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const w = (d4 - d3) / (d4 - d3 + (d5 - d6));
    const qx = bx + w * (cx - bx), qy = by + w * (cy - by), qz = bz + w * (cz - bz);
    out[0] = qx; out[1] = qy; out[2] = qz;
    const dx = px - qx, dy = py - qy, dz = pz - qz;
    return dx * dx + dy * dy + dz * dz;
  }
  const den = 1 / (va + vb + vc), v = vb * den, w = vc * den;
  const qx = ax + abx * v + acx * w, qy = ay + aby * v + acy * w, qz = az + abz * v + acz * w;
  out[0] = qx; out[1] = qy; out[2] = qz;
  const dx = px - qx, dy = py - qy, dz = pz - qz;
  return dx * dx + dy * dy + dz * dz;
}

/**
 * The distance to a mesh at any point near it, exactly: from the triangles
 * nearest the grid's nodes round it (meshSdfWithin's `near`) and those next
 * to them, the least distance to any; signed as the grid's field is. Null
 * where no node round it is in the exact band. Read off the grid instead, a
 * distance is out between nodes by about h^2 / 8r round a curve (a sleeve
 * 2-3 mm small round on a 25 mm grid) and rounded through a crease.
 */
let walkSeen = new Int32Array(0);
let walkStamp = 0;

export function exactMeshDistance(g: Grid, near: Int32Array, points: number[][], tris: ArrayLike<number>, triNbrs: Int32Array[], px: number, py: number, pz: number, hint?: { tri: number; at: number[] }, packed?: Float64Array, footOut?: Float64Array, signed = false): number | null {
  const nT = triNbrs.length;
  if (walkSeen.length < nT) walkSeen = new Int32Array(nT);
  if (++walkStamp === 0x7fffffff) { walkSeen.fill(0); walkStamp = 1; }
  const stamp = walkStamp;
  let best = Infinity, bestT = -1;
  // Asked just by the last point asked of it (a gradient's steps, a point
  // lifted): on from the triangle nearest that one.
  if (hint && hint.tri >= 0 && Math.abs(px - hint.at[0]) + Math.abs(py - hint.at[1]) + Math.abs(pz - hint.at[2]) < 0.5 * g.h) {
    bestT = hint.tri;
    walkSeen[bestT] = stamp;
    if (packed) {
      best = triDistSqPacked(packed, bestT, px, py, pz);
    } else {
      const t3 = 3 * bestT;
      closestOnTri(px, py, pz, points[tris[t3]], points[tris[t3 + 1]], points[tris[t3 + 2]], Q);
      const dx = px - Q[0], dy = py - Q[1], dz = pz - Q[2];
      best = dx * dx + dy * dy + dz * dz;
    }
  } else {
    const dims = g.dims, nx = dims[0], ny = dims[1], nz = dims[2], min = g.min, invH = 1 / g.h;
    let fx = (px - min[0]) * invH;
    if (fx < 0) fx = 0; else if (fx > nx - 1) fx = nx - 1;
    let fy = (py - min[1]) * invH;
    if (fy < 0) fy = 0; else if (fy > ny - 1.0001) fy = ny - 1.0001;
    let fz = (pz - min[2]) * invH;
    if (fz < 0) fz = 0; else if (fz > nz - 1.0001) fz = nz - 1.0001;
    // On an X grid plane (notably x = 0 on an X-symmetric grid), include both
    // adjacent cells [i - 1, i] and [i, i + 1] so mirror queries at +/-x read
    // exact mirror corner stencils instead of both biasing toward +x.
    const i0 = Math.max(0, Math.floor(fx - 1e-6)), i1 = Math.min(nx - 1, Math.ceil(fx + 1e-6));
    const j = fy | 0, k = fz | 0;
    const nyNx = ny * nx, jkBase = k * nyNx + j * nx;
    for (let kz = 0; kz < 2; kz++) {
      const kOff = jkBase + (kz ? nyNx : 0);
      for (let jy = 0; jy < 2; jy++) {
        const kjOff = kOff + (jy ? nx : 0);
        for (let ix = i0; ix <= i1; ix++) {
          const t = near[kjOff + ix];
          if (t < 0 || walkSeen[t] === stamp) continue;
          walkSeen[t] = stamp;
          let d: number;
          if (packed) {
            d = triDistSqPacked(packed, t, px, py, pz);
          } else {
            const t3 = 3 * t;
            closestOnTri(px, py, pz, points[tris[t3]], points[tris[t3 + 1]], points[tris[t3 + 2]], Q);
            const dx = px - Q[0], dy = py - Q[1], dz = pz - Q[2];
            d = dx * dx + dy * dy + dz * dz;
          }
          if (d < best) { best = d; bestT = t; }
        }
      }
    }
    if (bestT < 0) return null;
  }
  // Then on from the nearest found, over the triangles round it, while that
  // finds a nearer: on a coarse grid the nodes' own nearest triangles can lie
  // a few triangles off the point's.
  if (packed) {
    for (let step = 0; step < 64; step++) {
      let next = -1;
      const nbrs = triNbrs[bestT];
      for (let ni = 0; ni < nbrs.length; ni++) {
        const n = nbrs[ni];
        if (walkSeen[n] === stamp) continue;
        walkSeen[n] = stamp;
        const d = triDistSqPacked(packed, n, px, py, pz);
        if (d < best - 1e-14) { best = d; next = n; }
      }
      if (next < 0) break;
      bestT = next;
    }
  } else {
    for (let step = 0; step < 64; step++) {
      let next = -1;
      const nbrs = triNbrs[bestT];
      for (let ni = 0; ni < nbrs.length; ni++) {
        const n = nbrs[ni];
        if (walkSeen[n] === stamp) continue;
        walkSeen[n] = stamp;
        const n3 = 3 * n;
        closestOnTri(px, py, pz, points[tris[n3]], points[tris[n3 + 1]], points[tris[n3 + 2]], Q);
        const dx = px - Q[0], dy = py - Q[1], dz = pz - Q[2];
        const d = dx * dx + dy * dy + dz * dz;
        if (d < best - 1e-14) { best = d; next = n; }
      }
      if (next < 0) break;
      bestT = next;
    }
  }
  if (hint) { hint.tri = bestT; hint.at[0] = px; hint.at[1] = py; hint.at[2] = pz; }
  if (footOut) {
    if (packed) {
      closestOnTriPacked(packed, bestT, px, py, pz, footOut);
    } else {
      const t3 = 3 * bestT;
      closestOnTri(px, py, pz, points[tris[t3]], points[tris[t3 + 1]], points[tris[t3 + 2]], Q);
      footOut[0] = Q[0]; footOut[1] = Q[1]; footOut[2] = Q[2];
    }
  }
  const dist = Math.sqrt(best);
  if (!signed) return dist;
  // Exact inside/outside sign using the same tie-broken facing rule as meshSdf:
  // across bestT and all vertex-adjacent neighbours at the same distance, the
  // face whose normal aligns most squarely with (p - foot) decides the side.
  let sign = 1, bestFacing = -1;
  const tieTol = 1e-6 + 1e-4 * dist, invDist = 1 / (dist > 1e-12 ? dist : 1e-12);
  const checkSign = (t: number, d2: number) => {
    const dt = Math.sqrt(d2);
    if (Math.abs(dt - dist) > tieTol) return;
    let ax: number, ay: number, az: number, bx: number, by: number, bz: number, cx: number, cy: number, cz: number;
    if (packed) {
      const o = t * 9;
      ax = packed[o]; ay = packed[o + 1]; az = packed[o + 2];
      bx = packed[o + 3]; by = packed[o + 4]; bz = packed[o + 5];
      cx = packed[o + 6]; cy = packed[o + 7]; cz = packed[o + 8];
      closestOnTriPacked(packed, t, px, py, pz, signFoot);
    } else {
      const t3 = 3 * t;
      const a = points[tris[t3]], b = points[tris[t3 + 1]], c = points[tris[t3 + 2]];
      ax = a[0]; ay = a[1]; az = a[2];
      bx = b[0]; by = b[1]; bz = b[2];
      cx = c[0]; cy = c[1]; cz = c[2];
      closestOnTri(px, py, pz, a, b, c, Q);
      signFoot[0] = Q[0]; signFoot[1] = Q[1]; signFoot[2] = Q[2];
    }
    const abx = bx - ax, aby = by - ay, abz = bz - az;
    const acx = cx - ax, acy = cy - ay, acz = cz - az;
    const n0 = aby * acz - abz * acy;
    const n1 = abz * acx - abx * acz;
    const n2 = abx * acy - aby * acx;
    const nl = Math.sqrt(n0 * n0 + n1 * n1 + n2 * n2);
    if (nl < 1e-12) return;
    const side = (px - signFoot[0]) * n0 + (py - signFoot[1]) * n1 + (pz - signFoot[2]) * n2;
    const facing = (side < 0 ? -side : side) / nl * invDist;
    if (facing > bestFacing) { bestFacing = facing; sign = side < 0 ? -1 : 1; }
  };
  checkSign(bestT, best);
  const signNbrs = triNbrs[bestT];
  for (let ni = 0; ni < signNbrs.length; ni++) {
    const n = signNbrs[ni];
    let d2: number;
    if (packed) {
      d2 = triDistSqPacked(packed, n, px, py, pz);
    } else {
      const n3 = 3 * n;
      closestOnTri(px, py, pz, points[tris[n3]], points[tris[n3 + 1]], points[tris[n3 + 2]], Q);
      const dx = px - Q[0], dy = py - Q[1], dz = pz - Q[2];
      d2 = dx * dx + dy * dy + dz * dz;
    }
    checkSign(n, d2);
  }
  return sign * dist;
}
const Q = [0, 0, 0];
const signFoot = new Float64Array(3);

/** The cell of sheetSeeds' grid, metres: fixed, so what it finds is the same whatever grid a garment is modelled on. */
const SHEET_CELL = 0.02;

export interface SheetSeeds {
  grid: Grid;
  near: Int32Array;
  /** Unit outward normals at each grid node (3 floats per node: nx, ny, nz; 0 if on surface or unset). */
  norm: Float32Array;
  /** Per-cell flag ((nx-1)*(ny-1)*(nz-1)): 1 if the cell has converging normals (possible concave crease) or boundary/surface corners; 0 if strictly convex/flat. */
  concave: Uint8Array;
}

/**
 * Where to start walks for the nearest point of a mesh (nearestSeededPacked),
 * on a fixed 20 mm grid whose X planes are strictly symmetric around x = 0:
 * centered parts get odd nx centered at x = 0, and left/right mirror parts
 * get exact negated X planes. Uses a fast 2-cell exact narrow band + symmetric
 * Voronoi propagation so build cost is O(N_grid), and precomputes a per-cell
 * concave-normal flag so convex/flat regions skip walks in O(1).
 */
export function sheetSeeds(points: number[][], tris: ArrayLike<number>, band: number, within: { lo: number[]; hi: number[] }, packed?: Float64Array): SheetSeeds | null {
  if (!points.length) return null;
  const h = SHEET_CELL, pad = band + 2 * h;
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (const p of points) for (let a = 0; a < 3; a++) { lo[a] = Math.min(lo[a], p[a] - pad); hi[a] = Math.max(hi[a], p[a] + pad); }
  for (let a = 0; a < 3; a++) { lo[a] = Math.max(lo[a], within.lo[a]); hi[a] = Math.min(hi[a], within.hi[a]); }
  let i0 = Math.floor(lo[0] / h), i1 = Math.ceil(hi[0] / h);
  if (i0 < 0 && i1 > 0) {
    const halfX = Math.max(-i0, i1);
    i0 = -halfX;
    i1 = halfX;
  }
  const j0 = Math.floor(lo[1] / h), j1 = Math.ceil(hi[1] / h);
  const k0 = Math.floor(lo[2] / h), k1 = Math.ceil(hi[2] / h);
  const at = [i0 * h, j0 * h, k0 * h];
  const dims: [number, number, number] = [Math.max(2, i1 - i0 + 1), Math.max(2, j1 - j0 + 1), Math.max(2, k1 - k0 + 1)];
  const [nx, ny, nz] = dims, N = nx * ny * nz, nyNx = nx * ny;
  const grid: Grid = { min: at, h, dims };
  const near = new Int32Array(N).fill(-1);
  const pk = packed ?? packTriangles(points, tris);
  // Narrow 2-cell exact band around the mesh, then propagate nearest-triangle Voronoi regions outward.
  const dInit = meshSdf(grid, points, tris, 2 * h, near, true);
  const d2 = new Float64Array(N);
  for (let q = 0; q < N; q++) {
    if (near[q] >= 0) { const v = dInit[q]; d2[q] = v * v; } else d2[q] = Infinity;
  }
  const gMin0 = at[0], gMin1 = at[1], gMin2 = at[2];
  const sweep = (di: number, dj: number, dk: number) => {
    const iStart = di > 0 ? 0 : nx - 1, iEnd = di > 0 ? nx : -1;
    const jStart = dj > 0 ? 0 : ny - 1, jEnd = dj > 0 ? ny : -1;
    const kStart = dk > 0 ? 0 : nz - 1, kEnd = dk > 0 ? nz : -1;
    for (let k = kStart; k !== kEnd; k += dk) {
      const pz = gMin2 + k * h, kOff = k * nyNx, kPrev = (k - dk) >= 0 && (k - dk) < nz ? (k - dk) * nyNx : -1;
      for (let j = jStart; j !== jEnd; j += dj) {
        const py = gMin1 + j * h, jkOff = kOff + j * nx, jPrev = (j - dj) >= 0 && (j - dj) < ny ? kOff + (j - dj) * nx : -1;
        const kPrevJ = kPrev >= 0 ? kPrev + j * nx : -1;
        for (let i = iStart; i !== iEnd; i += di) {
          const idx = jkOff + i;
          const px = gMin0 + i * h;
          let curT = near[idx], curD2 = d2[idx];
          const iPrev = i - di;
          if (iPrev >= 0 && iPrev < nx) {
            const t = near[jkOff + iPrev];
            if (t >= 0 && t !== curT) { const nd2 = triDistSqPacked(pk, t, px, py, pz); if (nd2 < curD2 - 1e-14) { curD2 = nd2; curT = t; } }
          }
          if (jPrev >= 0) {
            const t = near[jPrev + i];
            if (t >= 0 && t !== curT) { const nd2 = triDistSqPacked(pk, t, px, py, pz); if (nd2 < curD2 - 1e-14) { curD2 = nd2; curT = t; } }
          }
          if (kPrevJ >= 0) {
            const t = near[kPrevJ + i];
            if (t >= 0 && t !== curT) { const nd2 = triDistSqPacked(pk, t, px, py, pz); if (nd2 < curD2 - 1e-14) { curD2 = nd2; curT = t; } }
          }
          if (curT !== near[idx]) { near[idx] = curT; d2[idx] = curD2; }
        }
      }
    }
  };
  // Four symmetric sweeps covering +X and -X equally in both Y/Z directions.
  sweep(1, 1, 1);
  sweep(-1, 1, 1);
  sweep(1, -1, -1);
  sweep(-1, -1, -1);

  const norm = new Float32Array(N * 3);
  for (let k = 0, q = 0; k < nz; k++) {
    const pz = gMin2 + k * h;
    for (let j = 0; j < ny; j++) {
      const py = gMin1 + j * h;
      for (let i = 0; i < nx; i++, q++) {
        const t = near[q];
        if (t < 0) continue;
        const px = gMin0 + i * h;
        const dd2 = closestOnTriPacked(pk, t, px, py, pz, hitScratch);
        if (dd2 > 1e-16) {
          const inv = 1 / Math.sqrt(dd2);
          norm[3 * q] = (px - hitScratch[0]) * inv;
          norm[3 * q + 1] = (py - hitScratch[1]) * inv;
          norm[3 * q + 2] = (pz - hitScratch[2]) * inv;
        }
      }
    }
  }

  const cx = nx - 1, cy = ny - 1, cz = nz - 1, cyCx = cy * cx;
  const concave = new Uint8Array(cx * cy * cz);
  const eps = 1e-4;
  for (let k = 0; k < cz; k++) {
    const kOff = k * nyNx, kcOff = k * cyCx;
    for (let j = 0; j < cy; j++) {
      const jkOff = kOff + j * nx, jkcOff = kcOff + j * cx;
      for (let i = 0; i < cx; i++) {
        const q000 = jkOff + i;
        const q100 = q000 + 1, q010 = q000 + nx, q110 = q010 + 1;
        const q001 = q000 + nyNx, q101 = q001 + 1, q011 = q001 + nx, q111 = q011 + 1;
        // Conservative: mark concave if any corner has unset/zero normal or any cell edge has converging normals.
        const n000 = 3 * q000, n100 = 3 * q100, n010 = 3 * q010, n110 = 3 * q110;
        const n001 = 3 * q001, n101 = 3 * q101, n011 = 3 * q011, n111 = 3 * q111;
        if (
          near[q000] < 0 || near[q100] < 0 || near[q010] < 0 || near[q110] < 0 ||
          near[q001] < 0 || near[q101] < 0 || near[q011] < 0 || near[q111] < 0 ||
          (norm[n000] === 0 && norm[n000 + 1] === 0 && norm[n000 + 2] === 0) ||
          (norm[n100] === 0 && norm[n100 + 1] === 0 && norm[n100 + 2] === 0) ||
          (norm[n010] === 0 && norm[n010 + 1] === 0 && norm[n010 + 2] === 0) ||
          (norm[n110] === 0 && norm[n110 + 1] === 0 && norm[n110 + 2] === 0) ||
          (norm[n001] === 0 && norm[n001 + 1] === 0 && norm[n001 + 2] === 0) ||
          (norm[n101] === 0 && norm[n101 + 1] === 0 && norm[n101 + 2] === 0) ||
          (norm[n011] === 0 && norm[n011 + 1] === 0 && norm[n011 + 2] === 0) ||
          (norm[n111] === 0 && norm[n111 + 1] === 0 && norm[n111 + 2] === 0) ||
          norm[n100] < norm[n000] - eps || norm[n110] < norm[n010] - eps ||
          norm[n101] < norm[n001] - eps || norm[n111] < norm[n011] - eps ||
          norm[n010 + 1] < norm[n000 + 1] - eps || norm[n110 + 1] < norm[n100 + 1] - eps ||
          norm[n011 + 1] < norm[n001 + 1] - eps || norm[n111 + 1] < norm[n101 + 1] - eps ||
          norm[n001 + 2] < norm[n000 + 2] - eps || norm[n101 + 2] < norm[n100 + 2] - eps ||
          norm[n011 + 2] < norm[n010 + 2] - eps || norm[n111 + 2] < norm[n110 + 2] - eps
        ) {
          concave[jkcOff + i] = 1;
        }
      }
    }
  }
  return { grid, near, norm, concave };
}

/**
 * O(1) check whether a point c0 = p + (R - de) * n_foot is definitely clear
 * of any concave crease (strictly convex/flat cell, aligned normal, and nearest
 * corner triangle at distance >= R). Returns true when creaseRounded can skip.
 */
export function isCreaseFree(sd: SheetSeeds, packed: Float64Array, cx: number, cy: number, cz: number, nfx: number, nfy: number, nfz: number, R: number): boolean {
  const g = sd.grid, dims = g.dims, nx = dims[0], ny = dims[1], nz = dims[2];
  const min0 = g.min[0], min1 = g.min[1], min2 = g.min[2], h = g.h, invH = 1 / h;
  const max0 = min0 + (nx - 1) * h, max1 = min1 + (ny - 1) * h, max2 = min2 + (nz - 1) * h;
  if (cx < min0 || cx > max0 || cy < min1 || cy > max1 || cz < min2 || cz > max2) return false;
  let i = cx >= 0 ? Math.floor((cx - min0) * invH) : nx - 2 - Math.floor((max0 - cx) * invH);
  if (i < 0) i = 0; else if (i > nx - 2) i = nx - 2;
  let j = Math.floor((cy - min1) * invH);
  if (j < 0) j = 0; else if (j > ny - 2) j = ny - 2;
  let k = Math.floor((cz - min2) * invH);
  if (k < 0) k = 0; else if (k > nz - 2) k = nz - 2;
  if (sd.concave[(k * (ny - 1) + j) * (nx - 1) + i]) return false;
  // Nearest grid corner (symmetric in X).
  const ni = cx >= 0 ? Math.min(nx - 1, Math.round((cx - min0) * invH)) : Math.max(0, nx - 1 - Math.round((max0 - cx) * invH));
  const nj = Math.min(ny - 1, Math.max(0, Math.round((cy - min1) * invH)));
  const nk = Math.min(nz - 1, Math.max(0, Math.round((cz - min2) * invH)));
  const q = (nk * ny + nj) * nx + ni;
  const t = sd.near[q];
  if (t < 0) return false;
  const n3 = 3 * q;
  if (nfx * sd.norm[n3] + nfy * sd.norm[n3 + 1] + nfz * sd.norm[n3 + 2] < 0.9) return false;
  return triDistSqPacked(packed, t, cx, cy, cz) >= R * R - 1e-7;
}

export interface NearestHit {
  tri: number;
  d: number;
  x: number;
  y: number;
  z: number;
}

let seedExpanded = new Int32Array(0);
let seedExpStamp = 0;
const seedStarts = new Int32Array(9);
const hitScratch = new Float64Array(3);

/**
 * Nearest point of a packed mesh to (px, py, pz), walked downhill from `seed`
 * and the triangles nearest the 8 corners of `g`'s cell round it (with strictly
 * mirror-symmetric X cell indexing and shared expanded-triangle pruning).
 * Writes result into `out` with zero heap allocations.
 */
export function nearestSeededPacked(
  g: Grid,
  near: Int32Array,
  packed: Float64Array,
  triNbrs: Int32Array[],
  px: number,
  py: number,
  pz: number,
  seed: number,
  out: NearestHit,
): void {
  const nT = triNbrs.length;
  if (seedExpanded.length < nT) seedExpanded = new Int32Array(nT);
  if (walkSeen.length < nT) walkSeen = new Int32Array(nT);
  if (++seedExpStamp === 0x7fffffff) { seedExpanded.fill(0); seedExpStamp = 1; }
  const expStamp = seedExpStamp;

  let nStarts = 0;
  if (seed >= 0) seedStarts[nStarts++] = seed;

  const dims = g.dims, nx = dims[0], ny = dims[1], nz = dims[2];
  const min0 = g.min[0], min1 = g.min[1], min2 = g.min[2], h = g.h, invH = 1 / h;
  const max0 = min0 + (nx - 1) * h, max1 = min1 + (ny - 1) * h, max2 = min2 + (nz - 1) * h;
  if (px >= min0 && px <= max0 && py >= min1 && py <= max1 && pz >= min2 && pz <= max2) {
    // Strictly mirror-symmetric X cell index across x = 0 (including on exact grid planes).
    let i = px >= 0 ? Math.floor((px - min0) * invH) : nx - 2 - Math.floor((max0 - px) * invH);
    if (i < 0) i = 0; else if (i > nx - 2) i = nx - 2;
    let j = Math.floor((py - min1) * invH);
    if (j < 0) j = 0; else if (j > ny - 2) j = ny - 2;
    let k = Math.floor((pz - min2) * invH);
    if (k < 0) k = 0; else if (k > nz - 2) k = nz - 2;
    const nyNx = ny * nx, base = k * nyNx + j * nx + i;
    for (let c = 0; c < 8; c++) {
      const t = near[base + (c & 1) + ((c & 2) ? nx : 0) + ((c & 4) ? nyNx : 0)];
      if (t < 0) continue;
      let dup = false;
      for (let s = 0; s < nStarts; s++) if (seedStarts[s] === t) { dup = true; break; }
      if (!dup) seedStarts[nStarts++] = t;
    }
  }

  let bestT = -1, bestD2 = Infinity;
  for (let s = 0; s < nStarts; s++) {
    let curT = seedStarts[s];
    if (seedExpanded[curT] === expStamp) continue;
    if (++walkStamp === 0x7fffffff) { walkSeen.fill(0); walkStamp = 1; }
    const wStamp = walkStamp;
    walkSeen[curT] = wStamp;
    let curD2 = triDistSqPacked(packed, curT, px, py, pz);
    for (let step = 0; step < 512; step++) {
      if (seedExpanded[curT] === expStamp) break;
      seedExpanded[curT] = expStamp;
      const nbrs = triNbrs[curT];
      let next = -1, nextD2 = curD2;
      for (let ni = 0; ni < nbrs.length; ni++) {
        const n = nbrs[ni];
        if (walkSeen[n] === wStamp) continue;
        walkSeen[n] = wStamp;
        const d2 = triDistSqPacked(packed, n, px, py, pz);
        if (d2 < nextD2 - 1e-14) { nextD2 = d2; next = n; }
      }
      if (next < 0) {
        if (curD2 < bestD2) { bestD2 = curD2; bestT = curT; }
        break;
      }
      curT = next;
      curD2 = nextD2;
    }
  }
  if (bestT < 0) { out.tri = -1; out.d = Infinity; out.x = px; out.y = py; out.z = pz; return; }
  const d2 = closestOnTriPacked(packed, bestT, px, py, pz, hitScratch);
  out.tri = bestT;
  out.d = Math.sqrt(d2);
  out.x = hitScratch[0];
  out.y = hitScratch[1];
  out.z = hitScratch[2];
}

/** Each triangle's neighbours: those sharing a point with it. */
export function triangleNeighbours(nPoints: number, tris: ArrayLike<number>): Int32Array[] {
  // Each point's triangles, packed; then each triangle's, in the order met, once each.
  const nT = (tris.length / 3) | 0, start = new Int32Array(nPoints + 1);
  for (let q = 0; q < nT * 3; q++) start[tris[q] + 1]++;
  for (let v = 0; v < nPoints; v++) start[v + 1] += start[v];
  const fill = start.slice(0, nPoints), byPoint = new Int32Array(nT * 3);
  for (let t = 0; t < nT; t++) for (let e = 0; e < 3; e++) byPoint[fill[tris[3 * t + e]]++] = t;
  const seen = new Int32Array(nT).fill(-1), buf: number[] = [];
  const out: Int32Array[] = new Array(nT);
  for (let t = 0; t < nT; t++) {
    buf.length = 0;
    seen[t] = t;
    for (let e = 0; e < 3; e++) {
      const v = tris[3 * t + e];
      for (let q = start[v]; q < start[v + 1]; q++) { const o = byPoint[q]; if (seen[o] !== t) { seen[o] = t; buf.push(o); } }
    }
    out[t] = Int32Array.from(buf);
  }
  return out;
}

/** The finest a closing's grid is, metres: a 40 mm ball's is 16 mm, a fleece's (15 mm) 8 mm. */
const CLOSE_CELL = 0.008;

/**
 * How much nearer a mesh is once closed by a ball of radius `r` (closeSdf: a
 * hollow the ball cannot reach the bottom of, spanned), on a grid of its own
 * a third of `r` across: the same at any grid the garment is modelled on.
 * On the garment's grid it spanned nothing at 25 mm (a ball under 1.5 cells
 * closes nothing there) and spanned the hollows on a finer one, so a crotch
 * or a cleft moved as the grid was made finer. Null for no closing.
 */
export function closingSpan(points: number[][], tris: ArrayLike<number>, r: number, within?: { lo: number[]; hi: number[] }): { grid: Grid; span: Float32Array } | null {
  if (r <= 0 || !points.length) return null;
  // A third of the ball across, but never under CLOSE_CELL: a rib's ball
  // (5 mm) on 2 mm cells was a grid of some 10^8 nodes round a torso, and the
  // shell never finished. A ball under one and a half cells closes nothing
  // closeSdf can tell (as on the garment's own grid, where it was worked
  // before): a fabric that near hugging (rib, give 0.35) follows the hollow.
  const h = Math.max(r / 2.5, CLOSE_CELL), pad = r + 2 * h;
  if (r < 1.5 * h) return null;
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (const p of points) for (let a = 0; a < 3; a++) { lo[a] = Math.min(lo[a], p[a] - pad); hi[a] = Math.max(hi[a], p[a] + pad); }
  // On nodes at whole cells from the origin: the same for every mesh (an arm's
  // and its mirror image's alike, a node on the middle), so a closing reads
  // the same either side of the body and for any box it is worked in.
  const at = lo.map((v) => Math.floor(v / h) * h);
  let grid: Grid = { min: at, h, dims: [0, 1, 2].map((a) => Math.max(2, Math.ceil((hi[a] - at[a]) / h) + 1)) as [number, number, number] };
  if (within) {
    // Only as far round the box as a closing reaches (two balls' width and a
    // cell), on the same nodes: the same values in the
    // box for a share of the work (a shirt's box is the torso, its mesh the
    // whole form). Cut through the body there, the cells inside past the cut
    // read as air, but they lie farther than that from the box.
    const reach = 2 * r + 2 * h, i0: number[] = [], n: number[] = [];
    for (let a = 0; a < 3; a++) {
      const first = Math.max(0, Math.floor((within.lo[a] - reach - grid.min[a]) / h));
      const last = Math.min(grid.dims[a] - 1, Math.ceil((within.hi[a] + reach - grid.min[a]) / h));
      if (last - first < 1) return null;
      i0.push(first); n.push(last - first + 1);
    }
    grid = { min: grid.min.map((v, a) => v + i0[a] * h), h, dims: n as [number, number, number] };
  }
  // What it gives depends on the mesh, the ball and the grid alone: every
  // garment on the same form, whose box trims to the same nodes, reads the
  // same closing (a jacket, its collar's crossings checked, and its lining).
  const key = closingKey(points, tris, r, grid);
  const kept = closings.get(key.hash);
  if (kept && sameClosing(kept, key)) { closings.delete(key.hash); closings.set(key.hash, kept); return kept.out; }
  const d = meshSdf(grid, points, tris);
  const open = d.slice();
  closeSdf(grid, d, r);
  const span = new Float32Array(d.length);
  for (let q = 0; q < d.length; q++) { const v = open[q] - d[q]; if (v > 0 && open[q] > 0) span[q] = v; }
  const out = { grid, span };
  closings.set(key.hash, { ...key, out });
  while (closings.size > CLOSINGS_KEPT) closings.delete(closings.keys().next().value!);
  return out;
}

/** Closings worked lately (closingSpan), most recent last: read, never written, by those given them. */
const closings = new Map<string, ClosingKey & { out: { grid: Grid; span: Float32Array } }>();
/** How many: a form's parts each, for a few forms. */
const CLOSINGS_KEPT = 32;
interface ClosingKey { hash: string; pts: Float64Array; tris: Int32Array; r: number; min: number[]; h: number; dims: number[] }

function closingKey(points: number[][], tris: ArrayLike<number>, r: number, g: Grid): ClosingKey {
  const pts = new Float64Array(3 * points.length);
  for (let i = 0; i < points.length; i++) { pts[3 * i] = points[i][0]; pts[3 * i + 1] = points[i][1]; pts[3 * i + 2] = points[i][2]; }
  const ts = Int32Array.from(tris);
  // FNV-1a over the bits; a hit is checked in full (sameClosing).
  let h1 = 0x811c9dc5 | 0, h2 = 0x01000193 | 0;
  const mix = (w: number) => { h1 = Math.imul(h1 ^ w, 0x01000193); h2 = Math.imul(h2 ^ w, 0x5bd1e995) ^ (h2 >>> 13); };
  const words = new Uint32Array(pts.buffer);
  for (let i = 0; i < words.length; i++) mix(words[i]);
  for (let i = 0; i < ts.length; i++) mix(ts[i]);
  const tail = new Float64Array([r, g.h, ...g.min, ...g.dims]);
  const tw = new Uint32Array(tail.buffer);
  for (let i = 0; i < tw.length; i++) mix(tw[i]);
  return { hash: `${(h1 >>> 0).toString(16)}:${(h2 >>> 0).toString(16)}:${pts.length}:${ts.length}`, pts, tris: ts, r, min: g.min.slice(), h: g.h, dims: g.dims.slice() };
}

function sameClosing(a: ClosingKey, b: ClosingKey): boolean {
  if (a.r !== b.r || a.h !== b.h || a.pts.length !== b.pts.length || a.tris.length !== b.tris.length) return false;
  for (let k = 0; k < 3; k++) if (a.min[k] !== b.min[k] || a.dims[k] !== b.dims[k]) return false;
  for (let i = 0; i < a.pts.length; i++) if (a.pts[i] !== b.pts[i]) return false;
  for (let i = 0; i < a.tris.length; i++) if (a.tris[i] !== b.tris[i]) return false;
  return true;
}

/** A closing's span at a point (zero outside its grid). */
export function spanAt(c: { grid: Grid; span: Float32Array }, px: number, py: number, pz: number): number {
  const g = c.grid, dims = g.dims, nx = dims[0], ny = dims[1], nz = dims[2], min = g.min, invH = 1 / g.h;
  let fx = (px - min[0]) * invH;
  if (fx < 0 || fx > nx - 1) return 0;
  let fy = (py - min[1]) * invH;
  if (fy < 0 || fy > ny - 1) return 0;
  let fz = (pz - min[2]) * invH;
  if (fz < 0 || fz > nz - 1) return 0;
  if (fx > nx - 1.0001) fx = nx - 1.0001;
  if (fy > ny - 1.0001) fy = ny - 1.0001;
  if (fz > nz - 1.0001) fz = nz - 1.0001;
  const i = fx | 0, j = fy | 0, k = fz | 0, a = fx - i, b = fy - j, d = fz - k;
  const f = c.span, sy = nx, sz = nx * ny, o = k * sz + j * sy + i;
  const f000 = f[o], f100 = f[o + 1], f010 = f[o + sy], f110 = f[o + sy + 1];
  const f001 = f[o + sz], f101 = f[o + sz + 1], f011 = f[o + sz + sy], f111 = f[o + sz + sy + 1];
  const x00 = f000 + (f100 - f000) * a, x10 = f010 + (f110 - f010) * a;
  const x01 = f001 + (f101 - f001) * a, x11 = f011 + (f111 - f011) * a;
  const y0 = x00 + (x10 - x00) * b, y1 = x01 + (x11 - x01) * b;
  return y0 + (y1 - y0) * d;
}

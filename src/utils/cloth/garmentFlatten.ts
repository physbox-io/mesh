/**
 * A garment's panels flattened into pieces of cloth to cut. Each panel of the
 * modelled surface (garmentShell.ts) is laid flat: first conformally (LSCM,
 * angles kept), then relaxed as-rigid-as-possible (ARAP) so every triangle
 * keeps its size as well, because cloth does not stretch to order. What is
 * left over is the distortion: how much a panel had to stretch or shrink to
 * lie flat, which says whether it can be cut as it is or wants a dart.
 *
 * Pure: points and triangles in, flat pieces out.
 */

import { envelopeCholesky } from './envelopeCholesky';

export interface FlatPiece {
  name: string;
  /** Shell point index of each of the piece's points. */
  points: number[];
  /** Flat position of each point, metres: v runs up the body. */
  uv: [number, number][];
  /** Triangles, as indices into `points`/`uv`. */
  tris: number[];
  /** The piece's outline: indices into `points`, in order round it. */
  outline: number[];
  /** Most any edge had to stretch (+) or shrink (-) to lie flat, as a fraction. */
  maxStrain: number;
  /** Area flat over area in 3D, minus one. */
  areaChange: number;
  /**
   * The strain 95% of the piece is within, as a fraction: maxStrain without
   * its few worst slivers. Each edge counts for the cloth it stands for (a
   * third of each triangle it bounds): the triangles are smaller where the surface curves, which
   * is where a piece must stretch to lie flat, and counted alike, those edges
   * read half as much again as the cloth they are.
   */
  strain95: number;
  /** Loops inside the outline along seams, as indices into `points`: double-ended darts, their slits opened. */
  darts?: number[][];
  /** Eased cloth: per triangle corner j (indices into `tris`), how much longer than it is the edge from corner j to j+1 lies flat by its ease. */
  edgeEase?: number[];
  /** Grain angle in degrees relative to +v (0 = straight/warp, 90 = cross-grain, 45 = true bias). */
  grain?: number;
}

type V2 = [number, number];

/**
 * A panel's own points and triangles, from the shell's. A seam that runs
 * through the panel (a sleeve's underarm, a dart's slit) is opened: each of
 * its points gets one copy per side, so the panel can lie flat. Two
 * triangles share a point here only if they are joined round it by edges
 * that are not seams.
 */
function submesh(tris: number[], panelTris: number[], seamEdge: (a: number, b: number) => boolean) {
  // Triangles round each point, then grouped by flood fill across non-seam edges.
  const around = new Map<number, number[]>();
  for (const t of panelTris) for (let k = 0; k < 3; k++) {
    const g = tris[3 * t + k];
    (around.get(g) ?? around.set(g, []).get(g)!).push(t);
  }
  const copyOf = new Map<string, number>(); // `${t}:${g}` -> local point
  const points: number[] = [];
  for (const [g, ts] of around) {
    const group = new Map<number, number>();
    for (const t0 of ts) {
      if (group.has(t0)) continue;
      const id = points.length;
      points.push(g);
      const stack = [t0];
      group.set(t0, id);
      while (stack.length) {
        const t = stack.pop()!;
        // The two other corners: an edge g-o of t joins it to the other triangle round g with that edge.
        for (let k = 0; k < 3; k++) {
          const o = tris[3 * t + k];
          if (o === g || seamEdge(g, o)) continue;
          for (const u of ts) {
            if (group.has(u)) continue;
            if (tris[3 * u] === o || tris[3 * u + 1] === o || tris[3 * u + 2] === o) { group.set(u, id); stack.push(u); }
          }
        }
      }
    }
    for (const [t, id] of group) copyOf.set(`${t}:${g}`, id);
  }
  const local: number[] = [];
  for (const t of panelTris) for (let k = 0; k < 3; k++) local.push(copyOf.get(`${t}:${tris[3 * t + k]}`)!);
  return { points, tris: local };
}

/** Each triangle laid in its own plane: 2D coordinates of its corners, and its area. */
function triangleFrames(P: number[][], tris: number[]) {
  const out: { p: V2[]; area: number }[] = [];
  for (let t = 0; t < tris.length; t += 3) {
    const a = P[tris[t]], b = P[tris[t + 1]], c = P[tris[t + 2]];
    const e1 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], e2 = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    const l1 = Math.hypot(e1[0], e1[1], e1[2]) || 1e-12;
    const x = e1.map((v) => v / l1);
    const n = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
    const area = Math.hypot(n[0], n[1], n[2]) / 2;
    const y = [n[1] * x[2] - n[2] * x[1], n[2] * x[0] - n[0] * x[2], n[0] * x[1] - n[1] * x[0]];
    const yl = Math.hypot(y[0], y[1], y[2]) || 1e-12;
    const px = e2[0] * x[0] + e2[1] * x[1] + e2[2] * x[2], py = (e2[0] * y[0] + e2[1] * y[1] + e2[2] * y[2]) / yl;
    out.push({ p: [[0, 0], [l1, 0], [px, py]], area });
  }
  return out;
}

/**
 * Conjugate gradients on a symmetric positive (semi)definite operator,
 * preconditioned by its diagonal `diag` (Jacobi): without it the conformal
 * map of a panel of several thousand triangles had not converged in its
 * budget of steps, and the layout folded over itself.
 */
interface CgScratch {
  r: Float64Array;
  z: Float64Array;
  p: Float64Array;
  Ap: Float64Array;
  inv: Float64Array;
}

function makeCgScratch(diag: Float64Array): CgScratch {
  const n = diag.length;
  const inv = new Float64Array(n);
  for (let i = 0; i < n; i++) inv[i] = diag[i] > 1e-300 ? 1 / diag[i] : 1;
  return { r: new Float64Array(n), z: new Float64Array(n), p: new Float64Array(n), Ap: new Float64Array(n), inv };
}

function cg(apply: (x: Float64Array, out: Float64Array) => void, b: Float64Array, x: Float64Array, diag: Float64Array, iters = 2000, tol = 1e-12, scratch?: CgScratch) {
  const n = b.length;
  const { r, z, p, Ap, inv } = scratch ?? makeCgScratch(diag);
  apply(x, Ap);
  let rz = 0, rr = 0, bb = 0;
  for (let i = 0; i < n; i++) {
    const ri = b[i] - Ap[i], zi = inv[i] * ri;
    r[i] = ri; z[i] = zi; p[i] = zi;
    rz += ri * zi; rr += ri * ri; bb += b[i] * b[i];
  }
  const stop = tol * Math.max(1e-30, bb);
  for (let it = 0; it < iters && rr > stop; it++) {
    apply(p, Ap);
    let pAp = 0;
    for (let i = 0; i < n; i++) pAp += p[i] * Ap[i];
    if (Math.abs(pAp) < 1e-300) break;
    const alpha = rz / pAp;
    rr = 0;
    let rz2 = 0;
    for (let i = 0; i < n; i++) {
      x[i] += alpha * p[i];
      const ri = r[i] - alpha * Ap[i];
      const zi = inv[i] * ri;
      r[i] = ri; z[i] = zi;
      rr += ri * ri;
      rz2 += ri * zi;
    }
    const beta = rz2 / rz;
    rz = rz2;
    for (let i = 0; i < n; i++) p[i] = z[i] + beta * p[i];
  }
  return x;
}

/**
 * Least-squares conformal map. Unknowns u and v per point; per triangle, the
 * residual of the Cauchy-Riemann condition (grad v = R90 grad u), weighted by
 * the root of its area. Two points pinned, far apart, so the map is fixed.
 */
function lscm(n: number, tris: number[], frames: { p: V2[]; area: number }[], pin: [number, V2][]): V2[] {
  // Assemble exact symmetric normal equations M = A^T A in vertex-level CSR:
  // each off-diagonal 2x2 block between vertices (i, j) has the form
  // [[s, a], [-a, s]] where s = sum w^2 (g_i . g_j) and a = sum w^2 (g_i x g_j),
  // and each diagonal 2x2 block is diagV[i] * I_2.
  const T = frames.length;
  const pinned = new Map(pin);
  const isPinned = new Uint8Array(n);
  const pinU = new Float64Array(n), pinV = new Float64Array(n);
  for (const [i, q] of pin) { isPinned[i] = 1; pinU[i] = q[0]; pinV[i] = q[1]; }

  // Pass 1: count directed off-diagonal triangle contributions per free row.
  const rawCount = new Int32Array(n);
  for (let t = 0; t < T; t++) {
    const v0 = tris[3 * t], v1 = tris[3 * t + 1], v2 = tris[3 * t + 2];
    const f0 = !isPinned[v0], f1 = !isPinned[v1], f2 = !isPinned[v2];
    if (f0) { if (f1) rawCount[v0]++; if (f2) rawCount[v0]++; }
    if (f1) { if (f0) rawCount[v1]++; if (f2) rawCount[v1]++; }
    if (f2) { if (f0) rawCount[v2]++; if (f1) rawCount[v2]++; }
  }
  const rawPtr = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) rawPtr[i + 1] = rawPtr[i] + rawCount[i];
  const rawTotal = rawPtr[n];
  const rawCol = new Int32Array(rawTotal);
  const rawSym = new Float64Array(rawTotal);
  const rawSkew = new Float64Array(rawTotal);
  const rawFill = rawPtr.slice(0, n);
  const diagFree = new Float64Array(n);
  const b = new Float64Array(2 * n);

  const gx = new Float64Array(3), gy = new Float64Array(3), vs = new Int32Array(3);
  for (let t = 0; t < T; t++) {
    const { p, area } = frames[t];
    const w2 = Math.max(area, 1e-16);
    const inv2A = 1 / (2 * area || 1e-16);
    vs[0] = tris[3 * t]; vs[1] = tris[3 * t + 1]; vs[2] = tris[3 * t + 2];
    for (let j = 0; j < 3; j++) {
      const a = p[(j + 1) % 3], bp = p[(j + 2) % 3];
      gx[j] = -(bp[1] - a[1]) * inv2A;
      gy[j] = (bp[0] - a[0]) * inv2A;
    }
    for (let j = 0; j < 3; j++) {
      const vi = vs[j];
      if (isPinned[vi]) continue;
      const gxj = gx[j], gyj = gy[j];
      diagFree[vi] += w2 * (gxj * gxj + gyj * gyj);
      for (let k = 0; k < 3; k++) {
        if (k === j) continue;
        const vj = vs[k], gxk = gx[k], gyk = gy[k];
        const s = w2 * (gxj * gxk + gyj * gyk);
        const sk = w2 * (gyj * gxk - gxj * gyk);
        if (isPinned[vj]) {
          const xu = pinU[vj], xv = pinV[vj];
          b[2 * vi] -= s * xu + sk * xv;
          b[2 * vi + 1] -= s * xv - sk * xu;
        } else {
          const pos = rawFill[vi]++;
          rawCol[pos] = vj;
          rawSym[pos] = s;
          rawSkew[pos] = sk;
        }
      }
    }
  }

  // Pass 2: deduplicate each row into compact CSR (merges interior edges shared by 2 triangles).
  const stamp = new Int32Array(n).fill(-1);
  const slotOf = new Int32Array(n);
  const rowPtr = new Int32Array(n + 1);
  const colIdx = new Int32Array(rawTotal);
  const valSym = new Float64Array(rawTotal);
  const valSkew = new Float64Array(rawTotal);
  let nnz = 0;
  for (let i = 0; i < n; i++) {
    rowPtr[i] = nnz;
    for (let p = rawPtr[i], end = rawPtr[i + 1]; p < end; p++) {
      const j = rawCol[p];
      if (stamp[j] === i) {
        const dst = slotOf[j];
        valSym[dst] += rawSym[p];
        valSkew[dst] += rawSkew[p];
      } else {
        stamp[j] = i;
        slotOf[j] = nnz;
        colIdx[nnz] = j;
        valSym[nnz] = rawSym[p];
        valSkew[nnz] = rawSkew[p];
        nnz++;
      }
    }
  }
  rowPtr[n] = nnz;

  const apply = (y: Float64Array, out: Float64Array) => {
    for (let i = 0; i < n; i++) {
      const i2 = 2 * i, d = diagFree[i];
      let su = d * y[i2], sv = d * y[i2 + 1];
      for (let p = rowPtr[i], end = rowPtr[i + 1]; p < end; p++) {
        const j2 = 2 * colIdx[p];
        const yu = y[j2], yv = y[j2 + 1];
        const s = valSym[p], sk = valSkew[p];
        su += s * yu + sk * yv;
        sv += s * yv - sk * yu;
      }
      out[i2] = su;
      out[i2 + 1] = sv;
    }
  };
  const diag = new Float64Array(2 * n);
  for (let i = 0; i < n; i++) {
    const dv = isPinned[i] ? 1 : diagFree[i];
    diag[2 * i] = dv;
    diag[2 * i + 1] = dv;
  }
  const free = new Float64Array(2 * n);
  cg(apply, b, free, diag, 4000, 1e-18);
  const out: V2[] = [];
  for (let i = 0; i < n; i++) out.push(pinned.get(i) ?? [free[2 * i], free[2 * i + 1]]);
  return out;
}

/**
 * As-rigid-as-possible relaxation (local/global): each triangle's best
 * rotation of its true shape onto the current layout, then the layout that
 * best fits those rotated triangles (a cotangent Laplacian, solved by CG).
 */
function arap(n: number, tris: number[], frames: { p: V2[]; area: number }[], init: V2[], iters: number, eased: EasedTri[] = [], slitEdge?: (va: number, vb: number) => boolean): V2[] {
  const uv = init.map((q) => [q[0], q[1]] as V2);
  const frames0 = eased.length ? frames.map((f) => f.p.map((q) => [q[0], q[1]] as V2)) : [];
  // Edge opposite corner j of triangle t (between corners j+1 and j+2), its cotangent weight, flat.
  const nF = frames.length, E = 3 * nF;
  const ea = new Int32Array(E), eb = new Int32Array(E), ew = new Float64Array(E);
  const diag = new Float64Array(n);
  const rawCount = new Int32Array(n);
  for (let t = 0; t < nF; t++) {
    const p = frames[t].p;
    for (let j = 0; j < 3; j++) {
      const a = p[j], b = p[(j + 1) % 3], c = p[(j + 2) % 3];
      const ux = b[0] - a[0], uy = b[1] - a[1], vx = c[0] - a[0], vy = c[1] - a[1];
      const cr = Math.abs(ux * vy - uy * vx) || 1e-12;
      const va = tris[3 * t + ((j + 1) % 3)], vb = tris[3 * t + ((j + 2) % 3)];
      const boost = slitEdge?.(va, vb) ? 3.5 : 1;
      // Floor obtuse cotangents at 0.05 (not 1e-6) so seam-cut obtuse triangles
      // still constrain their longest (seam) edge instead of letting it run hot.
      const w = Math.max(0.05, (ux * vx + uy * vy) / cr) * 0.5 * boost;
      ea[3 * t + j] = va;
      eb[3 * t + j] = vb;
      ew[3 * t + j] = w;
      diag[va] += w;
      diag[vb] += w;
      rawCount[va]++;
      rawCount[vb]++;
    }
  }
  const ewBase = ew.slice();
  // Assemble deduplicated CSR structure for the cotangent Laplacian L once;
  // values can be refreshed in-place for IRLS reweighting passes.
  const rawPtr = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) rawPtr[i + 1] = rawPtr[i] + rawCount[i];
  const rawTotal = rawPtr[n];
  const rawCol = new Int32Array(rawTotal), rawEdge = new Int32Array(rawTotal);
  const rawFill = rawPtr.slice(0, n);
  for (let e = 0; e < E; e++) {
    const a = ea[e], b = eb[e];
    const pa = rawFill[a]++; rawCol[pa] = b; rawEdge[pa] = e;
    const pb = rawFill[b]++; rawCol[pb] = a; rawEdge[pb] = e;
  }
  const stamp = new Int32Array(n).fill(-1), slotOf = new Int32Array(n);
  const rowPtr = new Int32Array(n + 1);
  const colIdx = new Int32Array(rawTotal), val = new Float64Array(rawTotal);
  const edgeSlotA = new Int32Array(E), edgeSlotB = new Int32Array(E);
  let nnz = 0;
  for (let i = 0; i < n; i++) {
    rowPtr[i] = nnz;
    for (let p = rawPtr[i], end = rawPtr[i + 1]; p < end; p++) {
      const j = rawCol[p], e = rawEdge[p];
      let slot: number;
      if (stamp[j] === i) {
        slot = slotOf[j];
        val[slot] += ew[e];
      } else {
        stamp[j] = i;
        slot = nnz++;
        slotOf[j] = slot;
        colIdx[slot] = j;
        val[slot] = ew[e];
      }
      if (ea[e] === i) edgeSlotA[e] = slot; else edgeSlotB[e] = slot;
    }
  }
  rowPtr[n] = nnz;
  diag[0] += 1;
  const applyL = (x: Float64Array, out: Float64Array) => {
    for (let i = 0; i < n; i++) {
      let sum = diag[i] * x[i];
      for (let p = rowPtr[i], end = rowPtr[i + 1]; p < end; p++) sum -= val[p] * x[colIdx[p]];
      out[i] = sum;
    }
  };
  let scratch = makeCgScratch(diag);
  // The Laplacian is the same every iteration: factored once, each global step is two triangular solves (by CG, it was most of a flatten).
  let chol = envelopeCholesky(n, diag, rowPtr, colIdx, val, -1);
  const bu = new Float64Array(n), bv = new Float64Array(n);
  const xu = new Float64Array(n), xv = new Float64Array(n);
  for (let i = 0; i < n; i++) { xu[i] = uv[i][0]; xv[i] = uv[i][1]; }
  // Flat edge vectors per triangle (6 floats per triangle: e0x, e0y, e1x, e1y, e2x, e2y) for fast local-step access.
  const triEdge = new Float64Array(6 * nF);
  for (let t = 0; t < nF; t++) {
    const p = frames[t].p, o = 6 * t;
    triEdge[o] = p[1][0] - p[2][0]; triEdge[o + 1] = p[1][1] - p[2][1];
    triEdge[o + 2] = p[2][0] - p[0][0]; triEdge[o + 3] = p[2][1] - p[0][1];
    triEdge[o + 4] = p[0][0] - p[1][0]; triEdge[o + 5] = p[0][1] - p[1][1];
  }
  const runSteps = (steps: number) => {
    for (let it = 0; it < steps; it++) {
      // Eased cloth rests as long along the seam as the layout makes it, between
      // its true length and that plus its ease: its triangle stretched that way.
      for (const { t, ease, dir } of eased) {
        const p0 = frames0[t], i0 = tris[3 * t], i1 = tris[3 * t + 1], i2 = tris[3 * t + 2];
        const ax = p0[1][0] - p0[0][0], ay = p0[1][1] - p0[0][1], bx = p0[2][0] - p0[0][0], by = p0[2][1] - p0[0][1];
        const det = ax * by - ay * bx;
        if (Math.abs(det) < 1e-16) continue;
        // The layout's stretch along the seam: F dir, F = (current edges) (true edges)^-1.
        const x = (dir[0] * by - dir[1] * bx) / det, y = (ax * dir[1] - ay * dir[0]) / det;
        const fx = x * (xu[i1] - xu[i0]) + y * (xu[i2] - xu[i0]), fy = x * (xv[i1] - xv[i0]) + y * (xv[i2] - xv[i0]);
        const f = Math.min(1 + ease, Math.max(1, Math.sqrt(fx * fx + fy * fy)));
        const fp = p0.map((q) => { const along = (q[0] - p0[0][0]) * dir[0] + (q[1] - p0[0][1]) * dir[1]; return [q[0] + (f - 1) * along * dir[0], q[1] + (f - 1) * along * dir[1]] as V2; });
        frames[t].p = fp;
        const o = 6 * t;
        triEdge[o] = fp[1][0] - fp[2][0]; triEdge[o + 1] = fp[1][1] - fp[2][1];
        triEdge[o + 2] = fp[2][0] - fp[0][0]; triEdge[o + 3] = fp[2][1] - fp[0][1];
        triEdge[o + 4] = fp[0][0] - fp[1][0]; triEdge[o + 5] = fp[0][1] - fp[1][1];
      }
      bu.fill(0); bv.fill(0);
      for (let t = 0; t < nF; t++) {
        const e0 = 3 * t, o = 6 * t;
        const va0 = ea[e0], vb0 = eb[e0], w0 = ew[e0];
        const va1 = ea[e0 + 1], vb1 = eb[e0 + 1], w1 = ew[e0 + 1];
        const va2 = ea[e0 + 2], vb2 = eb[e0 + 2], w2 = ew[e0 + 2];
        const ex0 = triEdge[o], ey0 = triEdge[o + 1];
        const ex1 = triEdge[o + 2], ey1 = triEdge[o + 3];
        const ex2 = triEdge[o + 4], ey2 = triEdge[o + 5];
        const ux0 = xu[va0] - xu[vb0], uy0 = xv[va0] - xv[vb0];
        const ux1 = xu[va1] - xu[vb1], uy1 = xv[va1] - xv[vb1];
        const ux2 = xu[va2] - xu[vb2], uy2 = xv[va2] - xv[vb2];
        // Best rotation: from the covariance of true and current edges.
        const s00 = w0 * ux0 * ex0 + w1 * ux1 * ex1 + w2 * ux2 * ex2;
        const s01 = w0 * ux0 * ey0 + w1 * ux1 * ey1 + w2 * ux2 * ey2;
        const s10 = w0 * uy0 * ex0 + w1 * uy1 * ex1 + w2 * uy2 * ex2;
        const s11 = w0 * uy0 * ey0 + w1 * uy1 * ey1 + w2 * uy2 * ey2;
        const ra = s00 + s11, rb = s10 - s01;
        const rlen = Math.hypot(ra, rb);
        const c = rlen > 0 ? ra / rlen : 1, s = rlen > 0 ? rb / rlen : 0;
        const rx0 = w0 * (c * ex0 - s * ey0), ry0 = w0 * (s * ex0 + c * ey0);
        const rx1 = w1 * (c * ex1 - s * ey1), ry1 = w1 * (s * ex1 + c * ey1);
        const rx2 = w2 * (c * ex2 - s * ey2), ry2 = w2 * (s * ex2 + c * ey2);
        bu[va0] += rx0; bu[vb0] -= rx0; bv[va0] += ry0; bv[vb0] -= ry0;
        bu[va1] += rx1; bu[vb1] -= rx1; bv[va1] += ry1; bv[vb1] -= ry1;
        bu[va2] += rx2; bu[vb2] -= rx2; bv[va2] += ry2; bv[vb2] -= ry2;
      }
      bu[0] += xu[0]; bv[0] += xv[0];
      if (chol) { chol.solve(bu, xu); chol.solve(bv, xv); continue; }
      // Warm-started from the last layout; intermediate steps only need modest CG accuracy.
      const tol = it >= steps - 2 ? 1e-13 : 1e-10;
      cg(applyL, bu, xu, diag, 300, tol, scratch);
      cg(applyL, bv, xv, diag, 300, tol, scratch);
    }
  };
  runSteps(iters);
  // Iteratively reweighted ARAP (approximating Lp minimax distortion): when L2
  // ARAP concentrates >6% strain on seam-adjacent rows or boundary rims (e.g.
  // sleeve armhole/underarm seams), boost weights on hot edges and re-solve so
  // distortion spreads evenly. Accept a reweighted pass only when it lowers the
  // area-weighted 95th-percentile strain (or keeps it <5% while reducing peak
  // edge strain), so panels already at an intrinsic Gaussian-curvature floor
  // (like an undarted female knit bust) never regress in strain95.
  const metric = () => {
    const arr: [number, number][] = [];
    let peak = 0, area3 = 0, area2 = 0;
    for (let t = 0; t < nF; t++) {
      const fp = frames[t].p;
      const ta = Math.abs((fp[1][0] - fp[0][0]) * (fp[2][1] - fp[0][1]) - (fp[2][0] - fp[0][0]) * (fp[1][1] - fp[0][1])) / 2;
      const a3 = ta / 3, e0 = 3 * t;
      area3 += ta;
      const i0 = tris[3 * t], i1 = tris[3 * t + 1], i2 = tris[3 * t + 2];
      area2 += Math.abs((xu[i1] - xu[i0]) * (xv[i2] - xv[i0]) - (xu[i2] - xu[i0]) * (xv[i1] - xv[i0])) / 2;
      for (let j = 0; j < 3; j++) {
        const e = e0 + j, o = 2 * e;
        const l3 = Math.hypot(triEdge[o], triEdge[o + 1]);
        if (l3 < 1e-9) continue;
        const l2 = Math.hypot(xu[ea[e]] - xu[eb[e]], xv[ea[e]] - xv[eb[e]]);
        const st = Math.abs(l2 / l3 - 1);
        if (st > peak) peak = st;
        arr.push([st, a3]);
      }
    }
    arr.sort((p, q) => p[0] - q[0]);
    const total = arr.reduce((acc, p) => acc + p[1], 0);
    let seen = 0, p95 = 0;
    for (const [st, w] of arr) { seen += w; if (seen >= 0.95 * total) { p95 = st; break; } }
    const areaErr = area3 > 1e-12 ? Math.abs(area2 / area3 - 1) : 0;
    return { p95, peak, areaErr };
  };
  let best = metric();
  for (let pass = 0; pass < 2; pass++) {
    if (best.peak <= 0.045) break;
    const prevU = xu.slice(), prevV = xv.slice();
    const ref = Math.max(0.03, best.p95);
    diag.fill(0);
    val.fill(0, 0, nnz);
    for (let e = 0; e < E; e++) {
      const o = 2 * e;
      const l3 = Math.hypot(triEdge[o], triEdge[o + 1]);
      const l2 = Math.hypot(xu[ea[e]] - xu[eb[e]], xv[ea[e]] - xv[eb[e]]);
      const st = l3 > 1e-9 ? Math.abs(l2 / l3 - 1) : 0;
      const mult = Math.min(8, 1 + 3 * (st / ref) * (st / ref));
      const w = ewBase[e] * mult;
      ew[e] = w;
      diag[ea[e]] += w;
      diag[eb[e]] += w;
      val[edgeSlotA[e]] += w;
      val[edgeSlotB[e]] += w;
    }
    diag[0] += 1;
    chol = envelopeCholesky(n, diag, rowPtr, colIdx, val, -1);
    if (!chol) scratch = makeCgScratch(diag);
    runSteps(Math.min(iters, 8));
    // Re-normalize total 2D area to match 3D area on non-eased panels so
    // reweighting hot rim edges never introduces a global scale drift.
    if (!eased.length) {
      let a3 = 0, a2 = 0;
      for (let t = 0; t < nF; t++) {
        a3 += frames[t].area;
        const i0 = tris[3 * t], i1 = tris[3 * t + 1], i2 = tris[3 * t + 2];
        a2 += Math.abs((xu[i1] - xu[i0]) * (xv[i2] - xv[i0]) - (xu[i2] - xu[i0]) * (xv[i1] - xv[i0])) / 2;
      }
      if (a2 > 1e-12 && a3 > 1e-12) {
        const sc = Math.sqrt(a3 / a2);
        for (let i = 0; i < n; i++) { xu[i] *= sc; xv[i] *= sc; }
      }
    }
    const next = metric();
    const areaOk = eased.length > 0 || next.areaErr <= Math.max(0.009, best.areaErr + 1e-4);
    const ok = areaOk && (next.p95 <= best.p95 + 1e-4 || (next.p95 < 0.05 && next.peak < best.peak - 0.005));
    if (ok) {
      best = next;
    } else {
      xu.set(prevU);
      xv.set(prevV);
      break;
    }
  }
  for (let i = 0; i < n; i++) { uv[i][0] = xu[i]; uv[i][1] = xv[i]; }
  return uv;
}

/** The piece's boundary loops, in order, each its boundary edges chained: the longest first (its outline), then any inside it (a double-ended dart's slit, opened). */
function loopsOf(n: number, tris: number[]): number[][] {
  const key = (a: number, b: number) => a * n + b;
  const has = new Set<number>();
  for (let t = 0; t < tris.length; t += 3) for (let e = 0; e < 3; e++) has.add(key(tris[t + e], tris[t + ((e + 1) % 3)]));
  const next = new Map<number, number>();
  for (let t = 0; t < tris.length; t += 3) for (let e = 0; e < 3; e++) {
    const a = tris[t + e], b = tris[t + ((e + 1) % 3)];
    if (!has.has(key(b, a))) next.set(a, b);
  }
  const loops: number[][] = [];
  const seen = new Set<number>();
  for (const s of next.keys()) {
    if (seen.has(s)) continue;
    const loop: number[] = [];
    let v: number | undefined = s;
    while (v !== undefined && !seen.has(v)) { seen.add(v); loop.push(v); v = next.get(v); }
    loops.push(loop);
  }
  return loops.sort((a, b) => b.length - a.length);
}

/** The piece's outline, in order: its boundary edges chained. */
const outlineOf = (n: number, tris: number[]): number[] => loopsOf(n, tris)[0] ?? [];

/** A triangle within EASE_BAND of an eased edge: how much longer it may lie along the seam (`dir`, in its own frame). */
interface EasedTri { t: number; ease: number; dir: V2 }

/**
 * How far from an eased edge its ease is worked in, metres: a cap's ease is
 * shrunk into its seam allowance and the cloth just inside it. Measured on a
 * woven shirt's caps at 4%: over 3 cm, strain95 4.9%; over 2 cm (about a ring
 * of triangles), 5.4-5.7%; tapered to nothing at 3 cm, 5.4-5.8% even at 5%;
 * none, 6.2-6.4%.
 */
const EASE_BAND = 0.03;

/**
 * A piece's lengthening (an elbow's ease) is measured by columns across it
 * and bands along it this wide, metres, each smoothed over LENGTHEN_SMOOTH
 * either way; and tapered to what its seams ease in over LENGTHEN_TAPER in
 * from them. Measured on a woven jacket's sleeve at 80
 * degrees, flat strain95: 4.5% laid band by band, along the limb and capped
 * at the seam's own triangles; 3.8% along the piece as it lies flat, laid
 * again on it lengthened, smoothed 2 cm and tapered over 3. Smoothed 10 cm and
 * tapered over 9 it lay flatter still (3.4%), but worn it fitted the bent
 * elbow worse: the shirt and jacket's p99 8.1-8.4% against 7.3%.
 */
const LENGTHEN_BAND = 0.01;
const LENGTHEN_SMOOTH = 0.02;
const LENGTHEN_TAPER = 0.03;
/**
 * A lengthened piece's last ARAP pass runs this many times as long: its
 * lengthening (up to 40% at the outside of an elbow) is far from the surface
 * it starts from, and at the usual 15 steps it had not settled. Measured flat,
 * strain95 at 15/30/45 steps: a woven jacket's one-piece sleeve at 80 degrees
 * 3.76/3.44/3.43%, its two-piece top sleeve 3.46/2.77/2.60%; a plain sleeve
 * barely moves (3.22/3.20/3.21%).
 */
const LENGTHEN_ARAP = 3;

/**
 * `edgeEase` (shell points a, b of an outline edge): how much longer than it
 * is that edge may lie flat, a fraction (a sleeve cap eased into its
 * armhole). The cloth along it, within EASE_BAND inside it, is
 * free to lie that much longer along the seam, and that much of its stretch
 * along the seam is not counted as strain.
 */
/**
 * Cloth cut longer than the surface it is flattened from (an elbow's ease,
 * garmentShell's lengthen): each shell point where the surface would be with
 * the limb bent each way it has room for (`reach`, one set of points per
 * bend), and the way along the limb (`dir`, unit). What each triangle needs
 * is as long that way as the longest it is at any of them; a piece can carry
 * that only changing straight across it (more along its back edge than its
 * front, as a sleeve's back is cut longer than its front), so it is laid as
 * the least such line that gives every column across it what it needs in all
 * (a slash spread at the elbow), its seams taking
 * in no more than the fabric eases (`seam`) and a dart the rest.
 */
export interface PanelLengthen {
  reach: number[][][];
  dir: number[][];
  /** The most its seams may take in, a fraction, as far as the fabric eases (garmentFullness.capEase): the rest a dart takes up (garmentPlan). */
  seam: number;
  /**
   * By point, on a seam whose pieces either side are cut alike along it (a
   * two-piece sleeve's): how much longer the seam's own line is there bent to
   * the room it is cut for (NaN off such a seam). Each piece is laid to that
   * along it, so the two edges are as long as each other and the line, not
   * tapered to `seam`.
   */
  matched?: number[];
}

/** Serializable edge-ease entry (from garmentFullness.FullSide) for worker panel flattening. */
export interface FlattenEaseEntry {
  edges: number[];
  ratio: number;
}

/** Serializable inputs to `flattenPanel` so independent panels can fan out across worker slots. */
export interface FlattenTask {
  name: string;
  shellPoints: number[][];
  shellTris: number[];
  panelTris: number[];
  seamPaths: number[][];
  arapIters: number;
  upAxis: number[];
  easeEntries?: FlattenEaseEntry[];
  lengthen?: PanelLengthen;
}

/** Runs a serialized `FlattenTask` (used by `clothModelWorker` when fanning out panel ARAP flattens). */
export function runFlattenTask(t: FlattenTask): FlatPiece {
  const n = t.shellPoints.length;
  const edgeEase = t.easeEntries?.length
    ? (() => {
        const sets = t.easeEntries!.map((e) => ({ set: new Set(e.edges), ratio: e.ratio }));
        return (a: number, b: number) => {
          const ek = a < b ? a * n + b : b * n + a;
          for (const s of sets) if (s.set.has(ek)) return s.ratio - 1;
          return 0;
        };
      })()
    : undefined;
  return flattenPanel(t.name, t.shellPoints, t.shellTris, t.panelTris, t.seamPaths, t.arapIters, t.upAxis, edgeEase, t.lengthen);
}

/** `layOn` (internal): the piece's flat points to lay `lengthen` on; null, as it lies without it, and not again. */
export function flattenPanel(name: string, shellPoints: number[][], shellTris: number[], panelTris: number[], seamPaths: number[][] = [], arapIters = 15, upAxis: number[] = [0, 0, 1], edgeEase?: (a: number, b: number) => number, lengthen?: PanelLengthen, layOn?: V2[] | null): FlatPiece {
  // Lengthened, laid again on the piece as it then lies: laid on it as it lay
  // without, its lines across were not quite straight across it lengthened.
  if (lengthen && layOn === undefined) {
    const first = flattenPanel(name, shellPoints, shellTris, panelTris, seamPaths, arapIters, upAxis, edgeEase, lengthen, null);
    return flattenPanel(name, shellPoints, shellTris, panelTris, seamPaths, arapIters, upAxis, edgeEase, lengthen, first.uv);
  }
  const n0 = shellPoints.length;
  const seams = new Set<number>();
  for (const path of seamPaths) for (let k = 1; k < path.length; k++) { const a = path[k - 1], b = path[k]; seams.add(a < b ? a * n0 + b : b * n0 + a); }
  const { points, tris } = submesh(shellTris, panelTris, (a, b) => seams.has(a < b ? a * n0 + b : b * n0 + a));
  const P = points.map((g) => shellPoints[g]);
  if (P.length < 3 || tris.length < 3) {
    return { name, points, uv: P.map(() => [0, 0] as V2), tris, outline: outlineOf(P.length, tris), maxStrain: 0, strain95: 0, areaChange: 0 };
  }
  const frames = triangleFrames(P, tris);
  // Cut longer (`lengthen`): each triangle's shape to lie flat stretched
  // along the limb by as much longer as it is there bent to its room (its
  // corners at `reach`), and that stretch not counted as strain.
  const longer = new Map<number, { by: number; dir: V2 }>();
  if (lengthen) for (let t = 0; t < tris.length; t += 3) {
    const g = [points[tris[t]], points[tris[t + 1]], points[tris[t + 2]]];
    if (lengthen.reach.every((set) => g.every((k) => set[k] === shellPoints[k]))) continue;
    const A = P[tris[t]], B = P[tris[t + 1]], C = P[tris[t + 2]];
    const e1 = [B[0] - A[0], B[1] - A[1], B[2] - A[2]], e2 = [C[0] - A[0], C[1] - A[1], C[2] - A[2]];
    const l1 = Math.hypot(e1[0], e1[1], e1[2]) || 1e-12, x = e1.map((v) => v / l1);
    const nn = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
    const y = [nn[1] * x[2] - nn[2] * x[1], nn[2] * x[0] - nn[0] * x[2], nn[0] * x[1] - nn[1] * x[0]], yl = Math.hypot(y[0], y[1], y[2]) || 1e-12;
    const d3 = [0, 1, 2].map((k) => lengthen.dir[g[0]][k] + lengthen.dir[g[1]][k] + lengthen.dir[g[2]][k]);
    const dx = d3[0] * x[0] + d3[1] * x[1] + d3[2] * x[2], dy = (d3[0] * y[0] + d3[1] * y[1] + d3[2] * y[2]) / yl, dl = Math.hypot(dx, dy);
    if (dl < 1e-6) continue;
    const dir: V2 = [dx / dl, dy / dl];
    // The map from the triangle flat to it bent (F = [r1 r2] [c1 c2]^-1), and how far it takes `dir`.
    const fp = frames[t / 3].p, c1 = [fp[1][0] - fp[0][0], fp[1][1] - fp[0][1]], c2 = [fp[2][0] - fp[0][0], fp[2][1] - fp[0][1]];
    const det = c1[0] * c2[1] - c1[1] * c2[0];
    if (Math.abs(det) < 1e-14) continue;
    const a1 = (dir[0] * c2[1] - dir[1] * c2[0]) / det, a2 = (c1[0] * dir[1] - c1[1] * dir[0]) / det;
    let by = 0;
    for (const set of lengthen.reach) {
      const R = g.map((k) => set[k]);
      const r1 = [R[1][0] - R[0][0], R[1][1] - R[0][1], R[1][2] - R[0][2]], r2 = [R[2][0] - R[0][0], R[2][1] - R[0][1], R[2][2] - R[0][2]];
      by = Math.max(by, Math.hypot(a1 * r1[0] + a2 * r2[0], a1 * r1[1] + a2 * r2[1], a1 * r1[2] + a2 * r2[2]) - 1);
    }
    longer.set(t / 3, { by: Math.max(0, by), dir });
  }
  if (lengthen && longer.size) {
    // Laid as a cutter slashes and spreads a sleeve at the elbow: what the
    // piece needs, as it lies flat without it (across it u, along it v), added
    // as length along it that changes straight across it (a wedge opened along
    // the slash, the back edge spread most), so it lies flat exactly; spread
    // along it as the need is. Each column across the piece needs as much
    // added length as its triangles need in all (each its stretch times its
    // length along the piece): the wedge is the least straight line across
    // that gives every column what it needs (the upper hull's tangent at the
    // piece's middle), and none where that falls below nothing (its hinge).
    // Whole columns, not the few points that need most: those (the crook of a
    // sharp bend, a cut whose section is not round) moved with the pose, and
    // the wedge laid through them with it, 1.3-1.5 times as wide.
    const plainUv = layOn ?? flattenPanel(name, shellPoints, shellTris, panelTris, seamPaths, arapIters, upAxis, edgeEase).uv;
    const u = plainUv.map((q) => q[0]), v = plainUv.map((q) => q[1]);
    let uMin = Infinity, uMax = -Infinity, vMin = Infinity, vMax = -Infinity;
    for (let i = 0; i < P.length; i++) { uMin = Math.min(uMin, u[i]); uMax = Math.max(uMax, u[i]); vMin = Math.min(vMin, v[i]); vMax = Math.max(vMax, v[i]); }
    const nb = Math.max(2, Math.ceil((vMax - vMin) / LENGTHEN_BAND)), nc = Math.max(2, Math.ceil((uMax - uMin) / LENGTHEN_BAND));
    const bh = (vMax - vMin || 1) / nb, cw = (uMax - uMin || 1) / nc;
    // Added area by column (u) and band (v): each triangle's stretch times its flat area.
    const col = new Float64Array(nc), row = new Float64Array(nb);
    for (const [t, L] of longer) {
      const c = [tris[3 * t], tris[3 * t + 1], tris[3 * t + 2]];
      const area = Math.abs((u[c[1]] - u[c[0]]) * (v[c[2]] - v[c[0]]) - (u[c[2]] - u[c[0]]) * (v[c[1]] - v[c[0]])) / 2;
      const cu = (u[c[0]] + u[c[1]] + u[c[2]]) / 3, cv = (v[c[0]] + v[c[1]] + v[c[2]]) / 3;
      col[Math.min(nc - 1, Math.max(0, Math.floor((cu - uMin) / cw)))] += L.by * area;
      row[Math.min(nb - 1, Math.max(0, Math.floor((cv - vMin) / bh)))] += L.by * area;
    }
    // The wedge: added length W(u) = a + b u over each column's own.
    // Each column's smoothed over LENGTHEN_SMOOTH either way, as the bands are: a column a triangle wide caught whole triangles or none.
    const SM = Math.round(LENGTHEN_SMOOTH / LENGTHEN_BAND);
    const smooth = (xs: Float64Array) => Array.from(xs, (_, k) => { let a = 0, w = 0; for (let q = -SM; q <= SM; q++) { const r = xs[k + q]; if (r === undefined) continue; const ww = SM + 1 - Math.abs(q); a += r * ww; w += ww; } return a / w; });
    const cu = Array.from({ length: nc }, (_, j) => uMin + (j + 0.5) * cw), ce = smooth(col).map((x) => x / cw);
    const mid = (uMin + uMax) / 2;
    let wa = Math.max(...ce), wb = 0;
    for (let i = 0; i < nc; i++) for (let j = i + 1; j < nc; j++) {
      const b = (ce[j] - ce[i]) / (cu[j] - cu[i]), a = ce[i] - b * cu[i];
      if (a + b * mid >= wa + wb * mid) continue;
      if (ce.every((e, k) => a + b * cu[k] >= e - 1e-12)) { wa = a; wb = b; }
    }
    // Along the piece as the need is: what share of a column's added length each band takes.
    const sm = smooth(row);
    const total = sm.reduce((a, x) => a + x, 0) * bh;
    const share = (y: number) => { const f = Math.min(nb - 1, Math.max(0, (y - vMin) / bh - 0.5)), k = Math.floor(f), w = f - k; return (sm[k] * (1 - w) + sm[Math.min(nb - 1, k + 1)] * w) / (total || 1); };
    const by = Array.from({ length: P.length }, (_, i) => Math.max(0, wa + wb * u[i]) * share(v[i]));
    // Along its seams no more than the fabric eases in: what is more, the dart there takes up.
    const rim = new Set<number>();
    {
      const has = new Set<number>();
      for (let t = 0; t < tris.length; t += 3) for (let e = 0; e < 3; e++) has.add(tris[t + e] * P.length + tris[t + ((e + 1) % 3)]);
      for (let t = 0; t < tris.length; t += 3) for (let e = 0; e < 3; e++) { const a = tris[t + e], b = tris[t + ((e + 1) % 3)]; if (!has.has(b * P.length + a)) { rim.add(a); rim.add(b); } }
    }
    // Tapered to it over LENGTHEN_TAPER in from the seams: a hard step at the
    // seam's own triangles could not lie flat either.
    const alike = (i: number) => { const m = lengthen.matched?.[points[i]]; return m !== undefined && !Number.isNaN(m); };
    const rimPts = [...rim].filter((i) => !alike(i)).map((i) => [u[i], v[i]]);
    // Along a seam cut alike, laid to the seam's own lengthening there, worked
    // in over LENGTHEN_TAPER. (Laid straight across between two such seams, the
    // seams matched closer still, 1-3% in length, but the pieces lay flat
    // worse, 3.1-3.4% against 2.7-3.2%, and fitted the bent elbow no better.)
    const alikePts = [...rim].filter(alike);
    if (alikePts.length) for (let i = 0; i < P.length; i++) {
      let d = Infinity, at = 0;
      for (const q of alikePts) { const dd = (u[q] - u[i]) ** 2 + (v[q] - v[i]) ** 2; if (dd < d) { d = dd; at = lengthen.matched![points[q]]; } }
      const x = Math.min(1, Math.sqrt(d) / LENGTHEN_TAPER), w = x * x * (3 - 2 * x);
      by[i] = at + (by[i] - at) * w;
    }
    const toRim = Array.from({ length: P.length }, (_, i) => {
      let d = Infinity;
      for (const q of rimPts) d = Math.min(d, (q[0] - u[i]) ** 2 + (q[1] - v[i]) ** 2);
      return Math.sqrt(d);
    });
    const taper = (i: number) => { const x = Math.min(1, toRim[i] / LENGTHEN_TAPER); const w = x * x * (3 - 2 * x); return by[i] > lengthen.seam ? lengthen.seam + (by[i] - lengthen.seam) * w : by[i]; };
    for (const [t, L] of [...longer]) {
      const c = [tris[3 * t], tris[3 * t + 1], tris[3 * t + 2]];
      const laid = (taper(c[0]) + taper(c[1]) + taper(c[2])) / 3;
      if (!(laid > 1e-4)) { longer.delete(t); continue; }
      L.by = laid;
      // Along the piece as it lies flat (its v), not the limb's line: a
      // lengthening along v that changes straight across u lies flat exactly.
      {
        const fp = frames[t].p, c1 = [fp[1][0] - fp[0][0], fp[1][1] - fp[0][1]], c2 = [fp[2][0] - fp[0][0], fp[2][1] - fp[0][1]];
        const a1 = [u[c[1]] - u[c[0]], v[c[1]] - v[c[0]]], a2 = [u[c[2]] - u[c[0]], v[c[2]] - v[c[0]]];
        // F (frame -> flat) = [a1 a2][c1 c2]^-1; the frame direction F takes to (0, 1): [c1 c2][a1 a2]^-1 (0, 1).
        const da = a1[0] * a2[1] - a1[1] * a2[0];
        if (Math.abs(da) > 1e-14) {
          const x = -a2[0] / da, y = a1[0] / da;
          const d = [c1[0] * x + c2[0] * y, c1[1] * x + c2[1] * y], dl = Math.hypot(d[0], d[1]);
          if (dl > 1e-12) L.dir = [d[0] / dl, d[1] / dl];
        }
      }
    }
    // Those seams may lie that much longer, eased in; not a seam cut alike,
    // whose two edges are laid as long as each other.
    const given = edgeEase, seam = lengthen.seam, on = new Set<number>(), cutAlike = (g: number) => { const m = lengthen.matched?.[g]; return m !== undefined && !Number.isNaN(m); };
    for (const t of longer.keys()) for (let j = 0; j < 3; j++) on.add(points[tris[3 * t + j]]);
    edgeEase = (ga, gb) => Math.max(given?.(ga, gb) ?? 0, on.has(ga) && on.has(gb) && !(cutAlike(ga) && cutAlike(gb)) ? seam : 0);
  }
  const target = longer.size ? frames.map((f, t) => {
    const L = longer.get(t);
    if (!L) return f;
    const p0 = f.p[0];
    return { area: f.area, p: f.p.map((q) => { const along = (q[0] - p0[0]) * L.dir[0] + (q[1] - p0[1]) * L.dir[1]; return [q[0] + L.by * along * L.dir[0], q[1] + L.by * along * L.dir[1]] as V2; }) };
  }) : frames;
  // Pin the two points furthest apart, at their true distance, along u. A
  // panel across the body's middle (x = 0: a front, a back) is pinned at the
  // two ends of its centre line instead, so a piece the same either side
  // flattens the same either side: pinned at a sleeve's cuff and the hem's
  // far corner, a batwing gown's front came out lopsided, one sleeve higher.
  let a = 0, b = 1;
  let xLo = Infinity, xHi = -Infinity, yLo = Infinity, yHi = -Infinity, ySum = 0;
  for (const q of P) {
    xLo = Math.min(xLo, q[0]); xHi = Math.max(xHi, q[0]);
    yLo = Math.min(yLo, q[1]); yHi = Math.max(yHi, q[1]);
    ySum += q[1];
  }
  const across = xHi - xLo, depth = yHi - yLo;
  const mid = across > 0 && xLo < -0.25 * across && xHi > 0.25 * across;
  const rawMid = mid ? P.map((_, i) => i).filter((i) => Math.abs(P[i][0]) < 0.02 * across) : [];
  // Only restrict `onMid` to the dominant front/back side when `rawMid` itself spans BOTH front (-y)
  // and back (+y) across the body's depth (e.g. a 1-piece dual-crossing panel wrapping over head/shoulders),
  // never on an arc/collar whose centre-back naturally sits on one side while its tips curve forward!
  let midYLo = Infinity, midYHi = -Infinity;
  for (const i of rawMid) { midYLo = Math.min(midYLo, P[i][1]); midYHi = Math.max(midYHi, P[i][1]); }
  const dualCrossing = depth > 0 && midYLo < -0.15 * depth && midYHi > 0.15 * depth && (midYHi - midYLo) > 0.5 * depth;
  const domSign = ySum >= 0 ? 1 : -1;
  const sameSideMid = dualCrossing ? rawMid.filter((i) => P[i][1] * domSign >= 0) : rawMid;
  const onMid = sameSideMid.length >= 2 ? sameSideMid : rawMid;
  const stride = Math.max(1, Math.floor(P.length / 200));
  let far2 = -1;
  for (let i = 0; i < P.length; i += stride) {
    const pi = P[i], px = pi[0], py = pi[1], pz = pi[2];
    for (let j = 0; j < P.length; j++) {
      if (i === j) continue;
      const pj = P[j], dx = px - pj[0], dy = py - pj[1], dz = pz - pj[2];
      const dd2 = dx * dx + dy * dy + dz * dz;
      if (dd2 > far2) { far2 = dd2; a = i; b = j; }
    }
  }
  let far = far2 >= 0 ? Math.sqrt(far2) : -1;
  // Only where the centre line runs most of the piece: two pins close together
  // (a one-shouldered front that crosses the middle for a hand's breadth) would
  // leave the map's turn and scale to chance.
  let midFar = -1, ma = 0, mb = 0, midOff = Infinity;
  for (let ii = 0; ii < onMid.length; ii++) for (let jj = ii + 1; jj < onMid.length; jj++) {
    const i = onMid[ii], j = onMid[jj];
    const dd = Math.hypot(P[i][0] - P[j][0], P[i][1] - P[j][1], P[i][2] - P[j][2]);
    const xOff = Math.abs(P[i][0]) + Math.abs(P[j][0]);
    if (dd > midFar + 1e-6 || (Math.abs(dd - midFar) <= 1e-6 && xOff < midOff)) { midFar = dd; ma = i; mb = j; midOff = xOff; }
  }
  if (ma !== mb && midFar >= 0.6 * far && midFar > 1e-6) { far = midFar; a = ma; b = mb; }
  if (a === b || !(far > 1e-9)) { a = 0; b = 1; far = Math.max(1e-6, Math.hypot(P[0][0] - P[1][0], P[0][1] - P[1][1], P[0][2] - P[1][2])); }
  let uv = lscm(P.length, tris, target, [[a, [0, 0]], [b, [far, 0]]]);
  const eased: EasedTri[] = [];
  if (edgeEase) {
    const has = new Set<number>();
    for (let t = 0; t < tris.length; t += 3) for (let e = 0; e < 3; e++) has.add(tris[t + e] * P.length + tris[t + ((e + 1) % 3)]);
    const segs: { a: number[]; b: number[]; ease: number }[] = [];
    for (let t = 0; t < tris.length; t += 3) for (let j = 0; j < 3; j++) {
      const a = tris[t + j], b = tris[t + ((j + 1) % 3)];
      if (has.has(b * P.length + a)) continue; // inside the piece
      const ease = edgeEase(points[a], points[b]);
      if (ease > 0) segs.push({ a: P[a], b: P[b], ease });
    }
    if (segs.length) {
      for (let t = 0; t < tris.length; t += 3) {
        const A = P[tris[t]], B = P[tris[t + 1]], C = P[tris[t + 2]];
        const c = [0, 1, 2].map((k) => (A[k] + B[k] + C[k]) / 3);
        let best = Infinity, dir3 = [0, 0, 0], ease = 0;
        for (const sg of segs) {
          const d = [sg.b[0] - sg.a[0], sg.b[1] - sg.a[1], sg.b[2] - sg.a[2]], l2 = d[0] * d[0] + d[1] * d[1] + d[2] * d[2] || 1e-18;
          const u = Math.max(0, Math.min(1, ((c[0] - sg.a[0]) * d[0] + (c[1] - sg.a[1]) * d[1] + (c[2] - sg.a[2]) * d[2]) / l2));
          const dist = Math.hypot(c[0] - sg.a[0] - u * d[0], c[1] - sg.a[1] - u * d[1], c[2] - sg.a[2] - u * d[2]);
          if (dist < best) { best = dist; const l = Math.sqrt(l2); dir3 = [d[0] / l, d[1] / l, d[2] / l]; ease = sg.ease; }
        }
        const e = best < EASE_BAND ? ease : 0;
        if (e <= 0) continue;
        // The seam's direction in the triangle's own frame (triangleFrames: x along its first edge).
        const e1 = [B[0] - A[0], B[1] - A[1], B[2] - A[2]], e2 = [C[0] - A[0], C[1] - A[1], C[2] - A[2]];
        const l1 = Math.hypot(e1[0], e1[1], e1[2]) || 1e-12, x = e1.map((v) => v / l1);
        const nn = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
        const y = [nn[1] * x[2] - nn[2] * x[1], nn[2] * x[0] - nn[0] * x[2], nn[0] * x[1] - nn[1] * x[0]], yl = Math.hypot(y[0], y[1], y[2]) || 1e-12;
        const dx = dir3[0] * x[0] + dir3[1] * x[1] + dir3[2] * x[2], dy = (dir3[0] * y[0] + dir3[1] * y[1] + dir3[2] * y[2]) / yl, dl = Math.hypot(dx, dy);
        if (dl < 1e-6) continue;
        eased.push({ t: t / 3, ease: e, dir: [dx / dl, dy / dl] });
      }
    }
  }
  const easeOf = new Map(eased.map((et) => [et.t, et]));
  const frames3 = eased.length || longer.size ? target.map((f) => ({ p: f.p.map((q) => [q[0], q[1]] as V2), area: f.area })) : frames;
  // Edges where the piece was slit open along an internal seam or dart (both sides
  // in this piece, sharing shell endpoints) sew back to each other, so keep both
  // sides true to their shared 3D length.
  const shellEdgeCount = new Map<number, number>();
  for (let t = 0; t < tris.length; t += 3) for (let e = 0; e < 3; e++) {
    const ga = points[tris[t + e]], gb = points[tris[t + ((e + 1) % 3)]];
    const k = ga < gb ? ga * n0 + gb : gb * n0 + ga;
    if (seams.has(k)) shellEdgeCount.set(k, (shellEdgeCount.get(k) ?? 0) + 1);
  }
  const isSlitEdge = shellEdgeCount.size
    ? (va: number, vb: number) => {
        const ga = points[va], gb = points[vb];
        const k = ga < gb ? ga * n0 + gb : gb * n0 + ga;
        return (shellEdgeCount.get(k) ?? 0) >= 2;
      }
    : undefined;
  // Lengthened, relaxed further: its shape is far from the surface's, and from
  // where LSCM starts it ARAP takes longer to settle (pass 1 only lays it).
  // A seam cut alike (lengthen.matched) held as firmly as a slit to its length, so the piece across it is as long there.
  const alikeEdge = lengthen?.matched && longer.size
    ? (va: number, vb: number) => { const a = lengthen.matched![points[va]], b = lengthen.matched![points[vb]]; return a !== undefined && b !== undefined && !Number.isNaN(a) && !Number.isNaN(b) && seams.has(points[va] < points[vb] ? points[va] * n0 + points[vb] : points[vb] * n0 + points[va]); }
    : undefined;
  const heldEdge = alikeEdge ? (va: number, vb: number) => alikeEdge(va, vb) || (isSlitEdge?.(va, vb) ?? false) : isSlitEdge;
  uv = arap(P.length, tris, frames3, uv, longer.size && layOn ? arapIters * LENGTHEN_ARAP : arapIters, eased, heldEdge);
  const outline = outlineOf(P.length, tris);
  // Fair smooth runs of the 2D outline between corners (Taubin lambda/mu
  // filter, which removes alternating triangle-split sawtooth noise without
  // shrinking curved edges), then relax a few ARAP steps so interior
  // triangles conform smoothly.
  if (outline.length >= 6) {
    const m = outline.length;
    const smoothVtx: [number, number, number][] = [];
    for (let k = 0; k < m; k++) {
      const iPrev = outline[(k - 1 + m) % m], iCur = outline[k], iNext = outline[(k + 1) % m];
      const u1 = [P[iCur][0] - P[iPrev][0], P[iCur][1] - P[iPrev][1], P[iCur][2] - P[iPrev][2]];
      const u2 = [P[iNext][0] - P[iCur][0], P[iNext][1] - P[iCur][1], P[iNext][2] - P[iCur][2]];
      const l1 = Math.hypot(u1[0], u1[1], u1[2]) || 1, l2 = Math.hypot(u2[0], u2[1], u2[2]) || 1;
      const cos3 = (u1[0] * u2[0] + u1[1] * u2[1] + u1[2] * u2[2]) / (l1 * l2);
      const v1 = [uv[iCur][0] - uv[iPrev][0], uv[iCur][1] - uv[iPrev][1]];
      const v2 = [uv[iNext][0] - uv[iCur][0], uv[iNext][1] - uv[iCur][1]];
      const d1 = Math.hypot(v1[0], v1[1]) || 1, d2 = Math.hypot(v2[0], v2[1]) || 1;
      const cos2 = (v1[0] * v2[0] + v1[1] * v2[1]) / (d1 * d2);
      if (cos3 > 0.78 && cos2 > 0.78) smoothVtx.push([iPrev, iCur, iNext]);
    }
    const minEdge = new Float64Array(P.length).fill(Infinity);
    for (let t = 0; t < tris.length; t += 3) {
      for (let e = 0; e < 3; e++) {
        const i = tris[t + e], j = tris[t + ((e + 1) % 3)];
        const l3 = Math.hypot(P[i][0] - P[j][0], P[i][1] - P[j][1], P[i][2] - P[j][2]);
        if (l3 < minEdge[i]) minEdge[i] = l3;
        if (l3 < minEdge[j]) minEdge[j] = l3;
      }
    }
    const uv0 = uv.map((q) => [q[0], q[1]] as V2);
    for (let pass = 0; pass < 4; pass++) {
      for (const w of [0.40, -0.41]) {
        const next = new Map<number, V2>();
        for (const [iPrev, iCur, iNext] of smoothVtx) {
          const pa = uv[iPrev], pv = uv[iCur], pb = uv[iNext];
          const cu = pb[0] - pa[0], cv = pb[1] - pa[1];
          const c2 = cu * cu + cv * cv;
          if (c2 < 1e-12) continue;
          const t = ((pv[0] - pa[0]) * cu + (pv[1] - pa[1]) * cv) / c2;
          let nu = pv[0] + w * (pa[0] + t * cu - pv[0]);
          let nv = pv[1] + w * (pa[1] + t * cv - pv[1]);
          const du = nu - uv0[iCur][0], dv = nv - uv0[iCur][1], dl = Math.hypot(du, dv);
          const cap = 0.03 * minEdge[iCur];
          if (dl > cap && dl > 1e-12) { nu = uv0[iCur][0] + (du * cap) / dl; nv = uv0[iCur][1] + (dv * cap) / dl; }
          next.set(iCur, [nu, nv]);
        }
        for (const [iCur, q] of next) uv[iCur] = q;
      }
    }
  }
  // Turned so `upAxis` (the body's +z, or along a limb toward its root) runs
  // up the piece (+v), and mirrored if the layout came out face down.
  // Which way is up, triangle by triangle (the way height climbs across it
  // flat), each by its area and how steeply it climbs: a short band wrapped round the body flattens to
  // an arc, and its points' height against where they lie flat turned the
  // grain of a puffer's channels diagonal.
  let su = 0, sv = 0;
  const hAt = (q: number[]) => q[0] * upAxis[0] + q[1] * upAxis[1] + q[2] * upAxis[2];
  for (let t = 0; t < tris.length; t += 3) {
    const [i, j, k] = [tris[t], tris[t + 1], tris[t + 2]];
    const e1 = [uv[j][0] - uv[i][0], uv[j][1] - uv[i][1]], e2 = [uv[k][0] - uv[i][0], uv[k][1] - uv[i][1]];
    const det = e1[0] * e2[1] - e1[1] * e2[0];
    if (Math.abs(det) < 1e-14) continue;
    const d1 = hAt(P[j]) - hAt(P[i]), d2 = hAt(P[k]) - hAt(P[i]);
    // Not made unit: a triangle lying level (the top of a shoulder) has no up to give.
    const gu = (d1 * e2[1] - d2 * e1[1]) / det, gv = (e1[0] * d2 - e2[0] * d1) / det, area = Math.abs(det) / 2;
    su += gu * area; sv += gv * area;
  }
  const ang = Math.PI / 2 - Math.atan2(sv, su), c = Math.cos(ang), s = Math.sin(ang);
  uv = uv.map(([u, v]) => [c * u - s * v, s * u + c * v] as V2);
  let signed = 0;
  for (let t = 0; t < tris.length; t += 3) {
    const [p, q, r] = [uv[tris[t]], uv[tris[t + 1]], uv[tris[t + 2]]];
    signed += (q[0] - p[0]) * (r[1] - p[1]) - (r[0] - p[0]) * (q[1] - p[1]);
  }
  if (signed < 0) uv = uv.map(([u, v]) => [-u, v] as V2);
  // Distortion: edges and area, flat against true.
  let maxStrain = 0, area3 = 0, area2 = 0;
  const edgeEaseOut = eased.length ? new Array(tris.length).fill(0) : undefined;
  const strains: [number, number][] = [];
  for (let t = 0; t < tris.length; t += 3) {
    area3 += frames[t / 3].area;
    const [p, q, r] = [uv[tris[t]], uv[tris[t + 1]], uv[tris[t + 2]]];
    area2 += Math.abs((q[0] - p[0]) * (r[1] - p[1]) - (r[0] - p[0]) * (q[1] - p[1])) / 2;
    for (let e = 0; e < 3; e++) {
      const i = tris[t + e], j = tris[t + ((e + 1) % 3)];
      const l3 = Math.hypot(P[i][0] - P[j][0], P[i][1] - P[j][1], P[i][2] - P[j][2]);
      const l2 = Math.hypot(uv[i][0] - uv[j][0], uv[i][1] - uv[j][1]);
      // Eased cloth: its stretch along the seam, up to its ease, is the ease.
      const et = easeOf.get(t / 3);
      let allowed = 0;
      if (et) {
        const fp = frames[t / 3].p, ex = fp[(e + 1) % 3][0] - fp[e][0], ey = fp[(e + 1) % 3][1] - fp[e][1], el2 = ex * ex + ey * ey || 1e-18;
        allowed = (et.ease * (ex * et.dir[0] + ey * et.dir[1]) ** 2) / el2;
        edgeEaseOut![t + e] = allowed;
      }
      const L = longer.get(t / 3);
      if (L) {
        const fp = frames[t / 3].p, ex = fp[(e + 1) % 3][0] - fp[e][0], ey = fp[(e + 1) % 3][1] - fp[e][1], el2 = ex * ex + ey * ey || 1e-18;
        // Exactly as the triangle was stretched: an edge at an angle to it lengthens less than the stretch times cos^2 once it is large.
        allowed += Math.sqrt(1 + ((1 + L.by) ** 2 - 1) * ((ex * L.dir[0] + ey * L.dir[1]) ** 2 / el2)) - 1;
      }
      if (l3 > 1e-6) { const st0 = l2 / l3 - 1, st = st0 > 0 ? Math.max(0, st0 - allowed) : st0; strains.push([Math.abs(st), frames[t / 3].area / 3]); if (Math.abs(st) > Math.abs(maxStrain)) maxStrain = st; }
    }
  }
  // Centred on its own bounding box.
  let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
  for (const [u, v] of uv) { u0 = Math.min(u0, u); u1 = Math.max(u1, u); v0 = Math.min(v0, v); v1 = Math.max(v1, v); }
  uv = uv.map(([u, v]) => [u - (u0 + u1) / 2, v - (v0 + v1) / 2] as V2);
  strains.sort((x, y) => x[0] - y[0]);
  const whole = strains.reduce((acc, [, w]) => acc + w, 0);
  let strain95 = 0;
  for (let k = 0, acc = 0; k < strains.length; k++) { acc += strains[k][1]; strain95 = strains[k][0]; if (acc >= 0.95 * whole) break; }
  // Loops inside it that run all along seams: slits sewn closed, darts.
  const [outer = [], ...inner] = loopsOf(P.length, tris);
  const sewnShut = (l: number[]) => l.length >= 3 && l.every((v, k) => { const a = points[v], b = points[l[(k + 1) % l.length]]; return seams.has(a < b ? a * n0 + b : b * n0 + a); });
  const darts = inner.filter(sewnShut);
  return { name, points, uv, tris, outline: outer, ...(darts.length ? { darts } : {}), maxStrain, strain95, areaChange: area2 / Math.max(1e-12, area3) - 1, ...(edgeEaseOut ? { edgeEase: edgeEaseOut } : {}) };
}

/**
 * The mirror image of a flattened piece, as the piece across the body's
 * middle from it (shellMirror): each point its shell point's mirror image,
 * flat across (u to -u), each triangle and loop run the other way round so
 * it still faces up. Flattened apart, the two came out a millimetre apart
 * where nothing asked them to.
 */
export function mirrorFlat(flat: FlatPiece, mirror: number[], name: string): FlatPiece {
  const tris: number[] = [];
  for (let t = 0; t < flat.tris.length; t += 3) tris.push(flat.tris[t], flat.tris[t + 2], flat.tris[t + 1]);
  // Corner j's edge (j to j+1) of (a, c, b) is corner 2 - j's of (a, b, c): a-c is c-a, c-b is b-c, b-a is a-b.
  const edgeEase = flat.edgeEase && flat.tris.map((_, c) => flat.edgeEase![c - (c % 3) + 2 - (c % 3)]);
  return {
    ...flat,
    name,
    points: flat.points.map((g) => mirror[g]),
    uv: flat.uv.map(([u, v]) => [u === 0 ? 0 : -u, v] as V2),
    tris,
    outline: flat.outline.slice().reverse(),
    ...(flat.darts ? { darts: flat.darts.map((l) => l.slice().reverse()) } : {}),
    ...(edgeEase ? { edgeEase } : {}),
  };
}

/**
 * A piece across the body's middle that is its own mirror image (shellMirror),
 * made exactly so flat: turned so its middle runs up it (u = 0), and each
 * point and its mirror image's point set halfway between where the two
 * flattened, mirrored. Flattened in point order, a front came out up to
 * 0.6 mm off its own mirror image, and its two sides weighed and pulled
 * differently. `panelTris` the panel's triangles, in the piece's order;
 * the piece as it was if it is not its own mirror image.
 */
export function symmetricFlat(flat: FlatPiece, panelTris: number[], shellTris: number[], mirror: number[]): FlatPiece {
  if (flat.tris.length !== 3 * panelTris.length) return flat;
  const key = (a: number, b: number, c: number) => { const r = [a, b, c], k = r.indexOf(Math.min(a, b, c)); return `${r[k]},${r[(k + 1) % 3]},${r[(k + 2) % 3]}`; };
  const at = new Map<string, number>();
  panelTris.forEach((t, i) => at.set(key(shellTris[3 * t], shellTris[3 * t + 1], shellTris[3 * t + 2]), i));
  const mate = new Int32Array(flat.uv.length).fill(-1);
  for (let i = 0; i < panelTris.length; i++) {
    const s = [0, 1, 2].map((q) => shellTris[3 * panelTris[i] + q]);
    const j = at.get(key(mirror[s[0]], mirror[s[2]], mirror[s[1]]));
    if (j === undefined) return flat;
    const sj = [0, 1, 2].map((q) => shellTris[3 * panelTris[j] + q]);
    for (let q = 0; q < 3; q++) {
      const c = sj.indexOf(mirror[s[q]]), l = flat.tris[3 * i + q], lm = flat.tris[3 * j + c];
      if (mate[l] >= 0 && mate[l] !== lm) return flat;
      mate[l] = lm;
    }
  }
  for (let l = 0; l < mate.length; l++) if (mate[l] < 0 || mate[mate[l]] !== l) return flat;
  // Its middle: across it the way each point lies from its mirror image's, halfway between them.
  const uv = flat.uv;
  let dx = 0, dy = 0;
  for (let l = 0; l < uv.length; l++) {
    const m = mate[l]; if (m === l) continue;
    let ex = uv[l][0] - uv[m][0], ey = uv[l][1] - uv[m][1];
    if (ex * dx + ey * dy < 0 || (dx === 0 && dy === 0 && ex < 0)) { ex = -ex; ey = -ey; }
    dx += ex; dy += ey;
  }
  const dl = Math.hypot(dx, dy);
  if (dl < 1e-12) return flat;
  dx /= dl; dy /= dl;
  let c = 0;
  for (let l = 0; l < uv.length; l++) c += ((uv[l][0] + uv[mate[l]][0]) * dx + (uv[l][1] + uv[mate[l]][1]) * dy) / 2;
  c /= uv.length;
  // Turned so that runs along u, up the piece still up it (a turn, not a flip: it faces as it did).
  const turned = uv.map(([u, v]) => [u * dx + v * dy - c, -u * dy + v * dx] as V2);
  const out = turned.map((q) => q.slice() as V2);
  for (let l = 0; l < out.length; l++) {
    const m = mate[l];
    if (m === l) { out[l] = [0, turned[l][1]]; continue; }
    if (m < l) continue;
    const u = (turned[l][0] - turned[m][0]) / 2, v = (turned[l][1] + turned[m][1]) / 2;
    out[l] = [u, v]; out[m] = [u === 0 ? 0 : -u, v];
  }
  let v0 = Infinity, v1 = -Infinity;
  for (const q of out) { v0 = Math.min(v0, q[1]); v1 = Math.max(v1, q[1]); }
  return { ...flat, uv: out.map(([u, v]) => [u, v - (v0 + v1) / 2] as V2) };
}

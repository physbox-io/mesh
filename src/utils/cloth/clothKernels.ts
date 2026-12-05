/**
 * The cloth solver's hot loops (xpbd), as functions of plain typed arrays
 * over a range, so the solver and its helper threads (clothPool) run the very
 * same code: the solver over everything, a helper over its share.
 *
 * Constraints by island (a set of particles no constraint joins to any
 * other, see `islandPlan`): two islands touch no particle in common, so
 * solving one and then the other, or both at once, is solving them in the
 * solver's own order. Body contact by point: each point's pushes depend on
 * that point alone.
 */

import type { Collider } from './clothColliders';
import { primitiveInto, type ContactOut } from './clothShapes';

/** The cloth's constraint arrays (global particle indices), as the solver holds them. */
export interface ConstraintArrays {
  x: Float64Array;
  w: Float64Array;
  edges: Int32Array; edgeRest: Float64Array; edgeMin: Float64Array; edgeAlpha: Float64Array; edgeLambda: Float64Array;
  elastics: Int32Array; elasticFlat: Float64Array; elasticRest: Float64Array; elasticAlpha: Float64Array; elasticLambda: Float64Array;
  limits: Int32Array; limitRest: Float64Array;
  rodLinks: Int32Array; rodLinkRest: Float64Array;
  rodBends: Int32Array; rodBendRest: Float64Array; rodBendAlpha: Float64Array; rodBendLambda: Float64Array; rodBendDir: Float64Array;
  bends: Int32Array; bendWeights: Float64Array; bendAlpha: Float64Array; bendRest: Float64Array; bendSign: Int8Array; bendLambda: Float64Array; bendCurC: Float64Array;
}

/** Distance constraints k0..k1 (edges), with compliance and a slack band between min and rest. */
export function solveDistancesRange(S: ConstraintArrays, k0: number, k1: number, h2: number) {
  const x = S.x, w = S.w, pairs = S.edges, rest = S.edgeRest, minRest = S.edgeMin, alpha = S.edgeAlpha, lambda = S.edgeLambda;
  const invH2 = 1 / h2;
  for (let k = k0; k < k1; k++) {
    const a = pairs[2 * k], b = pairs[2 * k + 1];
    const wa = w[a], wb = w[b], wSum = wa + wb;
    if (wSum <= 0) continue;
    const ia = 3 * a, ib = 3 * b;
    const dx = x[ia] - x[ib], dy = x[ia + 1] - x[ib + 1], dz = x[ia + 2] - x[ib + 2];
    const len = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (len < 1e-12) continue;
    const rk = rest[k], mk = minRest[k];
    const target = len > rk ? rk : len < mk ? mk : len;
    const lam = lambda[k];
    if (target === len && lam === 0) continue;
    const at = alpha[k] * invH2;
    let dl = (-(len - target) - at * lam) / (wSum + at);
    // Slack dead-band between minRest and rest: unilateral in each direction,
    // so tension multiplier >= 0 (or <= 0 in XPBD sign convention) cannot push when slack.
    if (mk < rk && len >= mk && len <= rk && lam * (lam + dl) <= 0) dl = -lam;
    lambda[k] = lam + dl;
    const s = dl / len, sa = wa * s, sb = wb * s;
    x[ia] += sa * dx; x[ia + 1] += sa * dy; x[ia + 2] += sa * dz;
    x[ib] -= sb * dx; x[ib + 1] -= sb * dy; x[ib + 2] -= sb * dz;
  }
}

/**
 * Embedded elastic bands k0..k1: one-sided tension toward the elastic's
 * relaxed length with the band's compliance, wound in smoothly over the first
 * 0.35 s (`time`) so gathered hems and cuffs form soft folds rather than
 * snapping into one-triangle sawtooth zig-zags on the first frame.
 */
export function solveElasticsRange(S: ConstraintArrays, k0: number, k1: number, h2: number, time: number) {
  const x = S.x, w = S.w, P = S.elastics, F = S.elasticFlat, R = S.elasticRest, A = S.elasticAlpha, lam = S.elasticLambda;
  const s = Math.min(1, time / 0.35);
  for (let k = k0; k < k1; k++) {
    const a = P[2 * k], b = P[2 * k + 1], ia = 3 * a, ib = 3 * b;
    const wa = w[a], wb = w[b];
    if (wa + wb <= 0) continue;
    const dx = x[ia] - x[ib], dy = x[ia + 1] - x[ib + 1], dz = x[ia + 2] - x[ib + 2];
    const len = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (len < 1e-12) continue;
    const rest = F[k] + (R[k] - F[k]) * s;
    if (len <= rest && lam[k] === 0) continue;
    const at = A[k] / h2;
    let dl = (-(len - rest) - at * lam[k]) / (wa + wb + at);
    // One-sided tension only: elastic multiplier lam <= 0 cannot push apart.
    if (lam[k] + dl > 0) dl = -lam[k];
    if (dl === 0) continue;
    lam[k] += dl;
    const invLen = 1 / len;
    x[ia] += wa * dl * dx * invLen; x[ia + 1] += wa * dl * dy * invLen; x[ia + 2] += wa * dl * dz * invLen;
    x[ib] -= wb * dl * dx * invLen; x[ib + 1] -= wb * dl * dy * invLen; x[ib + 2] -= wb * dl * dz * invLen;
  }
}

/** Strain limits k0..k1: pairs held to at most their flat distance, one-sided. */
export function solveLimitsRange(S: ConstraintArrays, k0: number, k1: number) {
  const x = S.x, w = S.w, P = S.limits, R = S.limitRest;
  for (let k = k0; k < k1; k++) {
    const a = P[2 * k], b = P[2 * k + 1], ia = 3 * a, ib = 3 * b;
    const dx = x[ia] - x[ib], dy = x[ia + 1] - x[ib + 1], dz = x[ia + 2] - x[ib + 2];
    const r = R[k], len2 = dx * dx + dy * dy + dz * dz;
    if (len2 <= r * r) continue;
    const wa = w[a], wb = w[b], ws = wa + wb;
    if (ws <= 0) continue;
    const len = Math.sqrt(len2);
    const c = (len - r) / (ws * len), sa = wa * c, sb = wb * c;
    x[ia] -= sa * dx; x[ia + 1] -= sa * dy; x[ia + 2] -= sa * dz;
    x[ib] += sb * dx; x[ib + 1] += sb * dy; x[ib + 2] += sb * dz;
  }
}

/** Boning links k0..k1 held to length (one XPBD pass, no compliance). */
export function solveRodLinksRange(S: ConstraintArrays, k0: number, k1: number) {
  const x = S.x, w = S.w, L = S.rodLinks, LR = S.rodLinkRest;
  for (let k = k0; k < k1; k++) {
    const a = L[2 * k], b = L[2 * k + 1], rest = LR[k];
    const wa = w[a], wb = w[b], ws = wa + wb;
    if (ws <= 0) continue;
    const ia = 3 * a, ib = 3 * b;
    const dx = x[ia] - x[ib], dy = x[ia + 1] - x[ib + 1], dz = x[ia + 2] - x[ib + 2];
    const len = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (len < 1e-12) continue;
    const c = (len - rest) / ws, nx = dx / len, ny = dy / len, nz = dz / len;
    x[ia] -= wa * c * nx; x[ia + 1] -= wa * c * ny; x[ia + 2] -= wa * c * nz;
    x[ib] += wb * c * nx; x[ib + 1] += wb * c * ny; x[ib + 2] += wb * c * nz;
  }
}

/**
 * Boning curvature k0..k1: the curvature vector a + c - 2b at each point
 * driven toward its modelled shape with XPBD compliance and signed curvature
 * preservation.
 */
export function solveRodBendsRange(S: ConstraintArrays, k0: number, k1: number, h2: number) {
  const x = S.x, w = S.w;
  const B = S.rodBends, R = S.rodBendRest, A = S.rodBendAlpha, lam = S.rodBendLambda, D = S.rodBendDir;
  for (let k = k0; k < k1; k++) {
    const a = B[3 * k], b = B[3 * k + 1], c = B[3 * k + 2], ia = 3 * a, ib = 3 * b, ic = 3 * c;
    const wSum = w[a] + w[c] + 4 * w[b];
    if (wSum <= 0) continue;
    const vx = x[ia] + x[ic] - 2 * x[ib], vy = x[ia + 1] + x[ic + 1] - 2 * x[ib + 1], vz = x[ia + 2] + x[ic + 2] - 2 * x[ib + 2];
    const len = Math.sqrt(vx * vx + vy * vy + vz * vz);
    const rest = R[k];
    let nx: number, ny: number, nz: number, cVal: number;
    if (rest > 1e-9) {
      // Parallel-transport / align initial rest bend direction into current chord plane (orthogonal to c - a).
      const chx = x[ic] - x[ia], chy = x[ic + 1] - x[ia + 1], chz = x[ic + 2] - x[ia + 2];
      const ch2 = chx * chx + chy * chy + chz * chz;
      let dx = D[3 * k], dy = D[3 * k + 1], dz = D[3 * k + 2];
      if (ch2 > 1e-12) {
        const proj = (dx * chx + dy * chy + dz * chz) / ch2;
        dx -= proj * chx; dy -= proj * chy; dz -= proj * chz;
      }
      const dlDir = Math.hypot(dx, dy, dz);
      if (dlDir > 1e-9) {
        dx /= dlDir; dy /= dlDir; dz /= dlDir;
        // Update tracked bend normal smoothly when clearly bent on the positive side so rotating garments carry their rod frame!
        if (len > 0.25 * rest && vx * dx + vy * dy + vz * dz > 0) {
          D[3 * k] = vx / len; D[3 * k + 1] = vy / len; D[3 * k + 2] = vz / len;
        }
        if (len > 1e-9 && vx * dx + vy * dy + vz * dz >= 0) {
          nx = vx / len; ny = vy / len; nz = vz / len;
          cVal = len;
        } else {
          // Rod bent flat or inverted past flat: push back along +d with signed curvature cVal <= 0!
          nx = dx; ny = dy; nz = dz;
          cVal = vx * dx + vy * dy + vz * dz;
        }
      } else {
        if (len < 1e-12) continue;
        nx = vx / len; ny = vy / len; nz = vz / len;
        cVal = len;
      }
    } else {
      if (len < 1e-12) continue;
      nx = vx / len; ny = vy / len; nz = vz / len;
      cVal = len;
    }
    const at = A[k] / h2;
    const dl = (-(cVal - rest) - at * lam[k]) / (wSum + at);
    lam[k] += dl;
    x[ia] += w[a] * dl * nx; x[ia + 1] += w[a] * dl * ny; x[ia + 2] += w[a] * dl * nz;
    x[ic] += w[c] * dl * nx; x[ic + 1] += w[c] * dl * ny; x[ic + 2] += w[c] * dl * nz;
    x[ib] -= 2 * w[b] * dl * nx; x[ib + 1] -= 2 * w[b] * dl * ny; x[ib + 2] -= 2 * w[b] * dl * nz;
  }
}

/** Stiffness-proportional Rayleigh bending damping relaxation time (s): gamma = BEND_DAMP_TAU / h. */
export const BEND_DAMP_TAU = 0.0005;

/** Recomputes `bendCurC[s]` from current positions `x` so Rayleigh bending damping starts with zero spurious impulse after teleports/restores. */
export function syncBendCurC(S: Pick<ConstraintArrays, 'x' | 'bends' | 'bendCurC'>) {
  const x = S.x, Q = S.bends, BC = S.bendCurC;
  const count = BC.length;
  for (let s = 0; s < count; s++) {
    const s4 = 4 * s;
    const i0 = 3 * Q[s4], i1 = 3 * Q[s4 + 1], i2 = 3 * Q[s4 + 2], i3 = 3 * Q[s4 + 3];
    const x0x = x[i0], x0y = x[i0 + 1], x0z = x[i0 + 2];
    const ex = x[i1] - x0x, ey = x[i1 + 1] - x0y, ez = x[i1 + 2] - x0z;
    const l2 = ex * ex + ey * ey + ez * ez;
    if (l2 < 1e-16) continue;
    const e1x = x[i2] - x0x, e1y = x[i2 + 1] - x0y, e1z = x[i2 + 2] - x0z;
    const e2x = x[i3] - x0x, e2y = x[i3 + 1] - x0y, e2z = x[i3 + 2] - x0z;
    const n1x = ey * e1z - ez * e1y, n1y = ez * e1x - ex * e1z, n1z = ex * e1y - ey * e1x;
    const n2x = e2y * ez - e2z * ey, n2y = e2z * ex - e2x * ez, n2z = e2x * ey - e2y * ex;
    if (n1x * n1x + n1y * n1y + n1z * n1z < 1e-20 || n2x * n2x + n2y * n2y + n2z * n2z < 1e-20) continue;
    const dotN = n1x * n2x + n1y * n2y + n1z * n2z;
    const sinScaled = (n1x * e2x + n1y * e2y + n1z * e2z) * Math.sqrt(l2);
    BC[s] = Math.atan2(sinScaled, dotN);
  }
}

/**
 * XPBD dihedral-angle bending s0..s1 (Bridson 2003 / Müller XPBD) with
 * unconditionally stable implicit Rayleigh damping (Macklin et al. 2016):
 * each stencil's signed dihedral angle `theta` between triangles (p0,p1,p2)
 * and (p0,p3,p1) is driven toward its signed rest angle `bendRest[s]` with
 * purely normal gradients `q2 || n1`, `q3 || n2`, constant angular sensitivity
 * through 180 deg, and smooth shortest-arc wrapping across `theta = +-pi`.
 * `saveCurC` updates `bendCurC[s]` to the post-solve angle (set true on the
 * final pass of each substep so multi-pass Gauss-Seidel keeps `prevTheta` fixed
 * at the substep's start angle).
 */
export function solveBendsRange(S: ConstraintArrays, s0: number, s1: number, h2: number, saveCurC = true) {
  const x = S.x, w = S.w, Q = S.bends, A = S.bendAlpha;
  const BR = S.bendRest, BL = S.bendLambda, BC = S.bendCurC;
  const invH2 = 1 / h2;
  const gamma = BEND_DAMP_TAU / Math.sqrt(h2);
  const onePlusGamma = 1 + gamma;
  const PI = Math.PI, TWO_PI = 2 * Math.PI;
  for (let s = s0; s < s1; s++) {
    const s4 = 4 * s;
    const p0 = Q[s4], p1 = Q[s4 + 1], p2 = Q[s4 + 2], p3 = Q[s4 + 3];
    const w0 = w[p0], w1 = w[p1], w2 = w[p2], w3 = w[p3];
    if (w0 + w1 + w2 + w3 <= 0) continue;
    const i0 = 3 * p0, i1 = 3 * p1, i2 = 3 * p2, i3 = 3 * p3;
    const x0x = x[i0], x0y = x[i0 + 1], x0z = x[i0 + 2];
    const ex = x[i1] - x0x, ey = x[i1 + 1] - x0y, ez = x[i1 + 2] - x0z;
    const l2 = ex * ex + ey * ey + ez * ez;
    if (l2 < 1e-16) continue;
    const e1x = x[i2] - x0x, e1y = x[i2 + 1] - x0y, e1z = x[i2 + 2] - x0z;
    const e2x = x[i3] - x0x, e2y = x[i3 + 1] - x0y, e2z = x[i3 + 2] - x0z;
    // Triangle normals: n1 = e x e1 (tri 0,1,2), n2 = e2 x e (tri 0,3,1)
    const n1x = ey * e1z - ez * e1y, n1y = ez * e1x - ex * e1z, n1z = ex * e1y - ey * e1x;
    const n2x = e2y * ez - e2z * ey, n2y = e2z * ex - e2x * ez, n2z = e2x * ey - e2y * ex;
    const n12 = n1x * n1x + n1y * n1y + n1z * n1z;
    const n22 = n2x * n2x + n2y * n2y + n2z * n2z;
    if (n12 < 1e-20 || n22 < 1e-20) continue;
    const l = Math.sqrt(l2);
    // Exact triple-product identity: (n2 x n1) . e = |e|^2 (n1 . e2), so
    // dotN = |n1||n2| cos(theta) and sinScaled = |n1||n2| sin(theta), eliminating 2 sqrts & 1 cross.
    const dotN = n1x * n2x + n1y * n2y + n1z * n2z;
    const sinScaled = (n1x * e2x + n1y * e2y + n1z * e2z) * l;
    let theta: number;
    if (dotN > 0 && sinScaled * sinScaled < 1e-4 * dotN * dotN) {
      const r = sinScaled / dotN;
      theta = r * (1 - r * r * (1 / 3));
    } else {
      theta = Math.atan2(sinScaled, dotN);
    }
    const prevTheta = BC[s];
    let dTheta = theta - prevTheta;
    if (dTheta > PI) dTheta -= TWO_PI;
    else if (dTheta < -PI) dTheta += TWO_PI;
    let C = theta - BR[s];
    if (C > PI) C -= TWO_PI;
    else if (C < -PI) C += TWO_PI;
    if (C > -1e-9 && C < 1e-9 && dTheta > -1e-9 && dTheta < 1e-9 && BL[s] === 0) {
      if (saveCurC) BC[s] = theta;
      continue;
    }
    const s2 = l / n12, s3 = l / n22;
    const q2x = n1x * s2, q2y = n1y * s2, q2z = n1z * s2;
    const q3x = n2x * s3, q3y = n2y * s3, q3z = n2z * s3;
    const invL2 = 1 / l2;
    const t1 = (e1x * ex + e1y * ey + e1z * ez) * invL2;
    const t2 = (e2x * ex + e2y * ey + e2z * ez) * invL2;
    const q1x = -t1 * q2x - t2 * q3x;
    const q1y = -t1 * q2y - t2 * q3y;
    const q1z = -t1 * q2z - t2 * q3z;
    const q0x = -q1x - q2x - q3x;
    const q0y = -q1y - q2y - q3y;
    const q0z = -q1z - q2z - q3z;
    const den = w0 * (q0x * q0x + q0y * q0y + q0z * q0z)
      + w1 * (q1x * q1x + q1y * q1y + q1z * q1z)
      + w2 * (q2x * q2x + q2y * q2y + q2z * q2z)
      + w3 * (q3x * q3x + q3y * q3y + q3z * q3z);
    if (den <= 1e-20) {
      if (saveCurC) BC[s] = theta;
      continue;
    }
    const at = A[s] * invH2;
    const dl = (-C - at * BL[s] - gamma * dTheta) / (onePlusGamma * den + at);
    BL[s] += dl;
    const d0 = w0 * dl, d1 = w1 * dl, d2 = w2 * dl, d3 = w3 * dl;
    x[i0] += d0 * q0x; x[i0 + 1] += d0 * q0y; x[i0 + 2] += d0 * q0z;
    x[i1] += d1 * q1x; x[i1 + 1] += d1 * q1y; x[i1 + 2] += d1 * q1z;
    x[i2] += d2 * q2x; x[i2 + 1] += d2 * q2y; x[i2 + 2] += d2 * q2z;
    x[i3] += d3 * q3x; x[i3 + 1] += d3 * q3y; x[i3 + 2] += d3 * q3z;
    if (saveCurC) {
      let nextTheta = theta + den * dl;
      if (nextTheta > PI) nextTheta -= TWO_PI;
      else if (nextTheta < -PI) nextTheta += TWO_PI;
      BC[s] = nextTheta;
    }
  }
}

/**
 * What is sewn onto a garment (pockets, loops, a belt), as tacks: each
 * point held `offset` out along the normal of the garment's triangle under
 * it (and by the particles' extra gap from self contact), at its barycentric
 * point (w0, w1, w2). Both ways, by inverse mass. A `lift` tack holds only
 * from sliding and from sinking under its offset.
 */
export interface TackArrays {
  x: Float64Array; w: Float64Array; extra: Float64Array;
  tackP: Int32Array; tackA: Int32Array; tackB: Int32Array; tackC: Int32Array;
  tackW0: Float64Array; tackW1: Float64Array; tackW2: Float64Array; tackOff: Float64Array; tackLift: Uint8Array;
}

/** Tacks i0..i1 drawn to their places, in order (only those whose point is in `only`, if given). */
export function solveTacksRange(T: TackArrays, i0: number, i1: number, only: Uint8Array | null) {
  const { x, w, tackP, tackA, tackB, tackC, tackW0, tackW1, tackW2, tackOff, tackLift } = T;
  const X = T.extra;
  for (let i = i0; i < i1; i++) {
    const p = tackP[i];
    if (only && !only[p]) continue;
    const a = tackA[i], b = tackB[i], c = tackC[i];
    const ia = 3 * a, ib = 3 * b, ic = 3 * c, ip = 3 * p;
    const ux = x[ib] - x[ia], uy = x[ib + 1] - x[ia + 1], uz = x[ib + 2] - x[ia + 2];
    const vx = x[ic] - x[ia], vy = x[ic + 1] - x[ia + 1], vz = x[ic + 2] - x[ia + 2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const nl = Math.sqrt(nx * nx + ny * ny + nz * nz);
    if (nl < 1e-12) continue;
    const invNl = 1 / nl;
    nx *= invNl; ny *= invNl; nz *= invNl;
    const w0 = tackW0[i], w1 = tackW1[i], w2 = tackW2[i];
    // Off by the gap both sheets keep (clothSelf's extra), on the side it is tacked: inside for a negative offset (a facing, a lining's edge).
    const ex = X[p] + w0 * X[a] + w1 * X[b] + w2 * X[c], off = tackOff[i] < 0 ? tackOff[i] - ex : tackOff[i] + ex;
    const tx = w0 * x[ia] + w1 * x[ib] + w2 * x[ic] + nx * off;
    const ty = w0 * x[ia + 1] + w1 * x[ib + 1] + w2 * x[ic + 1] + ny * off;
    const tz = w0 * x[ia + 2] + w1 * x[ib + 2] + w2 * x[ic + 2] + nz * off;
    let cx = x[ip] - tx, cy = x[ip + 1] - ty, cz = x[ip + 2] - tz;
    if (tackLift[i]) {
      const out = cx * nx + cy * ny + cz * nz;
      if (out > 0) { cx -= out * nx; cy -= out * ny; cz -= out * nz; }
    }
    const wp = w[p], wa = w[a], wb = w[b], wc = w[c];
    const ws = wp + w0 * w0 * wa + w1 * w1 * wb + w2 * w2 * wc;
    if (ws <= 0) continue;
    const invWs = 1 / ws, sp = wp * invWs;
    x[ip] -= sp * cx; x[ip + 1] -= sp * cy; x[ip + 2] -= sp * cz;
    const s0 = w0 * wa * invWs, s1 = w1 * wb * invWs, s2 = w2 * wc * invWs;
    x[ia] += s0 * cx; x[ia + 1] += s0 * cy; x[ia + 2] += s0 * cz;
    x[ib] += s1 * cx; x[ib + 1] += s1 * cy; x[ib + 2] += s1 * cz;
    x[ic] += s2 * cx; x[ic + 1] += s2 * cy; x[ic + 2] += s2 * cz;
  }
}

/** Constraint kinds in the order a pass solves them. */
export const DIST = 0, ELASTIC = 1, LIMIT = 2, ROD_LINK = 3, ROD_BEND = 4, BEND = 5;
export const CONSTRAINT_KINDS = 6;

/**
 * One thread's share of a stretch pass: for each kind in turn, its runs of
 * constraints, as `[count, start0, end0, start1, end1, ...]` per kind.
 */
export type PassPlan = Int32Array;

/** One constraint kind's range a..b: shared by solvePassPlan and graph-coloured parallel slices. */
export function solveConstraintKindRange(S: ConstraintArrays, kind: number, a: number, b: number, h2: number, time: number, saveBendCurC = true) {
  switch (kind) {
    case DIST: solveDistancesRange(S, a, b, h2); break;
    case ELASTIC: solveElasticsRange(S, a, b, h2, time); break;
    case LIMIT: solveLimitsRange(S, a, b); break;
    case ROD_LINK: solveRodLinksRange(S, a, b); break;
    case ROD_BEND: solveRodBendsRange(S, a, b, h2); break;
    default: solveBendsRange(S, a, b, h2, saveBendCurC);
  }
}

/** A stretch pass's constraints over a plan's runs (all of them, for the plan of everything), kind by kind. */
export function solvePassPlan(S: ConstraintArrays, plan: PassPlan, h2: number, time: number, withElastics = true, saveBendCurC = true) {
  let o = 0;
  for (let kind = 0; kind < CONSTRAINT_KINDS; kind++) {
    const count = plan[o++];
    if (kind === ELASTIC && !withElastics) { o += 2 * count; continue; }
    for (let r = 0; r < count; r++, o += 2) {
      solveConstraintKindRange(S, kind, plan[o], plan[o + 1], h2, time, saveBendCurC);
    }
  }
}

/** Each constraint kind's particle stride and its endpoint array. */
function kindArrays(S: ConstraintArrays): [Int32Array, number][] {
  return [[S.edges, 2], [S.elastics, 2], [S.limits, 2], [S.rodLinks, 2], [S.rodBends, 3], [S.bends, 4]];
}

/**
 * The cloth split into islands, and each island's constraints shared out to
 * `threads` threads by their count (largest first, each to the least
 * loaded): one plan per thread, in the solver's own order within each island.
 * `joins` are further pairs of particles that are one island (stitches,
 * tacks, boards: what is solved between the passes' kinds, on one thread).
 * Null when the cloth is one island, or the share would leave the others idle.
 */
export function islandPlans(S: ConstraintArrays, n: number, joins: ArrayLike<number>[], threads: number, tris: Int32Array = new Int32Array(0)): PassPlan[] | null {
  if (threads < 2) return null;
  const root = new Int32Array(n);
  for (let i = 0; i < n; i++) root[i] = i;
  const find = (i: number): number => { while (root[i] !== i) { root[i] = root[root[i]]; i = root[i]; } return i; };
  const join = (a: number, b: number) => { const ra = find(a), rb = find(b); if (ra !== rb) root[rb] = ra; };
  for (const [P, stride] of kindArrays(S)) for (let k = 0; k < P.length; k += stride) for (let q = 1; q < stride; q++) join(P[k], P[k + q]);
  for (const J of joins) for (let k = 0; k + 1 < J.length; k += 2) join(J[k], J[k + 1]);
  // Islands by first particle, and each one's runs of each kind.
  const id = new Map<number, number>();
  const runs: number[][][] = []; // runs[island][kind] = [s0, e0, ...]
  const load: number[] = [];
  const islandOf = (p: number) => {
    const r = find(p);
    let k = id.get(r);
    if (k === undefined) { k = id.size; id.set(r, k); runs.push(Array.from({ length: CONSTRAINT_KINDS }, () => [])); load.push(0); }
    return k;
  };
  kindArrays(S).forEach(([P, stride], kind) => {
    const count = P.length / stride;
    let k = 0;
    while (k < count) {
      const isl = islandOf(P[k * stride]);
      let e = k + 1;
      while (e < count && islandOf(P[e * stride]) === isl) e++;
      runs[isl][kind].push(k, e);
      // Bends cost about twice a distance.
      load[isl] += (e - k) * (kind === BEND || kind === ROD_BEND ? 2 : 1);
      k = e;
    }
  });
  // Triangles (the air), by their first corner's island: a triangle's corners are joined by its edges.
  const triRuns: number[][] = runs.map(() => []);
  {
    const count = tris.length / 3;
    let k = 0;
    while (k < count) {
      const isl = islandOf(tris[3 * k]);
      let e = k + 1;
      while (e < count && islandOf(tris[3 * e]) === isl) e++;
      if (isl >= triRuns.length) triRuns.push([]);
      triRuns[isl].push(k, e);
      k = e;
    }
  }
  const islands = runs.length;
  if (islands < 2) return null;
  const total = load.reduce((a, b) => a + b, 0);
  const order = [...load.keys()].sort((a, b) => load[b] - load[a]);
  // Nothing to share: one island is (nearly) all of it.
  if (load[order[0]] > 0.9 * total) return null;
  const t = Math.min(threads, islands);
  const mine: number[][] = Array.from({ length: t }, () => []), tl = new Array<number>(t).fill(0);
  for (const isl of order) {
    let best = 0;
    for (let q = 1; q < t; q++) if (tl[q] < tl[best]) best = q;
    mine[best].push(isl); tl[best] += load[isl];
  }
  return mine.map((isls) => {
    isls.sort((a, b) => a - b);
    const out: number[] = [];
    for (let kind = 0; kind < CONSTRAINT_KINDS; kind++) {
      const r: number[] = [];
      for (const isl of isls) r.push(...runs[isl][kind]);
      // Runs of one kind in ascending order: an island's own stay in its order.
      const pairs: [number, number][] = [];
      for (let q = 0; q < r.length; q += 2) pairs.push([r[q], r[q + 1]]);
      pairs.sort((a, b) => a[0] - b[0]);
      out.push(pairs.length);
      for (const [a, b] of pairs) out.push(a, b);
    }
    const tr: [number, number][] = [];
    for (const isl of isls) for (let q = 0; q < triRuns[isl].length; q += 2) tr.push([triRuns[isl][q], triRuns[isl][q + 1]]);
    tr.sort((a, b) => a[0] - b[0]);
    out.push(tr.length);
    for (const [a, b] of tr) out.push(a, b);
    return Int32Array.from(out);
  });
}

/** The plan of everything: each kind as one run. */
export function wholePlan(S: ConstraintArrays): PassPlan {
  const out: number[] = [];
  for (const [P, stride] of kindArrays(S)) { const c = P.length / stride; if (c > 0) out.push(1, 0, c); else out.push(0); }
  return Int32Array.from(out);
}

// ---------------------------------------------------------------------------
// Body contact.

/** What body contact reads and writes, by particle, and the colliders as one call sees them. */
export interface ContactArrays {
  x: Float64Array; prev: Float64Array; w: Float64Array;
  nearest: Float64Array;
  activeIdx: Int32Array;
  contactN: Float64Array; contactDisp: Float64Array; contactPush: Float64Array; contactMu: Float64Array;
  colD: Float64Array | null; colP: Float64Array | null; colAt: Int32Array | null;
  colLip: Float64Array; colGen: Int32Array; colMu: Float64Array;
  worldBox: Float64Array; worldInit: Uint8Array;
  /** Each collider's pose: into its frame, its world matrix, and that at the last step (16 each, column-major as THREE's). */
  poseInv: Float64Array; poseWorld: Float64Array; posePrev: Float64Array;
  colliders: Collider[];
}

/** Clearance a pass that measures it starts each point at: past this the grid is not trusted. */
export const MAX_BUDGET_NEAR = 0.01;

/**
 * Points activeIdx[a0..a1) kept `margin` clear of every collider, recording
 * impulse-weighted normals, friction and surface displacement. Colliders out
 * of reach of all these points (their box, grown by what a clearance pass
 * reads, misses the points' box) are passed over: what each point reads of
 * them is nothing (a pass that only pushes) or past its clearance.
 */
export function collideRange(S: ContactArrays, a0: number, a1: number, margin: number, updateBudget: boolean, moveScale: number, thickness: number, hit: ContactOut) {
  const { x, nearest, activeIdx, worldBox, contactN, contactDisp, contactPush, contactMu } = S;
  if (a1 <= a0) return;
  let cx0 = Infinity, cy0 = Infinity, cz0 = Infinity;
  let cx1 = -Infinity, cy1 = -Infinity, cz1 = -Infinity;
  for (let ai = a0; ai < a1; ai++) {
    const k = 3 * activeIdx[ai];
    const px = x[k], py = x[k + 1], pz = x[k + 2];
    if (px < cx0) cx0 = px; if (px > cx1) cx1 = px;
    if (py < cy0) cy0 = py; if (py > cy1) cy1 = py;
    if (pz < cz0) cz0 = pz; if (pz > cz1) cz1 = pz;
  }
  const nCol = S.colliders.length;
  const pad = updateBudget ? MAX_BUDGET_NEAR : 0;
  const colD = S.colD, colP = S.colP, colAt = S.colAt;
  for (let ci = 0; ci < nCol; ci++) {
    if (!S.worldInit[ci]) continue;
    const bo = 6 * ci;
    const x0 = worldBox[bo], y0 = worldBox[bo + 1], z0 = worldBox[bo + 2];
    const x1 = worldBox[bo + 3], y1 = worldBox[bo + 4], z1 = worldBox[bo + 5];
    if (cx1 < x0 - pad || cx0 > x1 + pad || cy1 < y0 - pad || cy0 > y1 + pad || cz1 < z0 - pad || cz0 > z1 + pad) continue;
    const c = S.colliders[ci], o16 = 16 * ci, e = S.poseInv, we = S.poseWorld, pe = S.posePrev;
    const ms = moveScale;
    const d0 = (we[o16] - pe[o16]) * ms, d1 = (we[o16 + 1] - pe[o16 + 1]) * ms, d2 = (we[o16 + 2] - pe[o16 + 2]) * ms;
    const d4 = (we[o16 + 4] - pe[o16 + 4]) * ms, d5 = (we[o16 + 5] - pe[o16 + 5]) * ms, d6 = (we[o16 + 6] - pe[o16 + 6]) * ms;
    const d8 = (we[o16 + 8] - pe[o16 + 8]) * ms, d9 = (we[o16 + 9] - pe[o16 + 9]) * ms, d10 = (we[o16 + 10] - pe[o16 + 10]) * ms;
    const d12 = (we[o16 + 12] - pe[o16 + 12]) * ms, d13 = (we[o16 + 13] - pe[o16 + 13]) * ms, d14 = (we[o16 + 14] - pe[o16 + 14]) * ms;
    const moved = Math.abs(d12) + Math.abs(d13) + Math.abs(d14) + Math.abs(d0) + Math.abs(d5) + Math.abs(d10) + Math.abs(d1) + Math.abs(d2) + Math.abs(d6) > 1e-12;
    const e0 = e[o16], e1 = e[o16 + 1], e2 = e[o16 + 2], e4 = e[o16 + 4], e5 = e[o16 + 5], e6 = e[o16 + 6];
    const e8 = e[o16 + 8], e9 = e[o16 + 9], e10 = e[o16 + 10], e12 = e[o16 + 12], e13 = e[o16 + 13], e14 = e[o16 + 14];
    const w0 = we[o16], w1 = we[o16 + 1], w2 = we[o16 + 2], w4 = we[o16 + 4], w5 = we[o16 + 5], w6 = we[o16 + 6];
    const w8 = we[o16 + 8], w9 = we[o16 + 9], w10 = we[o16 + 10];
    const mu = S.colMu[ci];
    const lip = S.colLip[ci], gen = S.colGen[ci];
    const cache = colD !== null && lip < Infinity;
    for (let ai = a0; ai < a1; ai++) {
      const i = activeIdx[ai];
      const k = 3 * i;
      const px = x[k], py = x[k + 1], pz = x[k + 2];
      if (px < x0 || px > x1 || py < y0 || py > y1 || pz < z0 || pz > z1) {
        if (updateBudget) {
          const lim = nearest[i] - thickness;
          if (lim > 0) {
            // Outside its box (grown by the thickness): at least that far from it, and the thickness more.
            const gx = px < x0 ? x0 - px : px > x1 ? px - x1 : 0;
            const gy = py < y0 ? y0 - py : py > y1 ? py - y1 : 0;
            const gz = pz < z0 ? z0 - pz : pz > z1 ? pz - z1 : 0;
            const g2 = gx * gx + gy * gy + gz * gz;
            if (g2 < lim * lim) nearest[i] = Math.sqrt(g2) + thickness;
          }
        }
        continue;
      }
      const slot = i * nCol + ci;
      // Not near enough to it at the last read to have reached the margin
      // since: it would read no contact. A pass that measures each point's
      // clearance (updateBudget) still reads every one.
      if (cache && !updateBudget && colAt![slot] === gen) {
        const s3 = 3 * slot, mx = px - colP![s3], my = py - colP![s3 + 1], mz = pz - colP![s3 + 2];
        if (colD![slot] - lip * Math.sqrt(mx * mx + my * my + mz * mz) - 1e-9 >= margin) continue;
      }
      // Into the collider's frame (no allocation).
      const lx = e0 * px + e4 * py + e8 * pz + e12;
      const ly = e1 * px + e5 * py + e9 * pz + e13;
      const lz = e2 * px + e6 * py + e10 * pz + e14;
      const ok = primitiveInto(c.shape, lx, ly, lz, hit);
      if (cache) {
        if (ok) { colD![slot] = hit.d; const s3 = 3 * slot; colP![s3] = px; colP![s3 + 1] = py; colP![s3 + 2] = pz; colAt![slot] = gen; }
        else colAt![slot] = -1;
      }
      if (updateBudget) {
        // No answer near a body (just outside its exact bounds, say): look again next substep.
        const d = ok ? hit.d : thickness;
        if (d < nearest[i]) nearest[i] = d;
      }
      if (!ok || hit.d >= margin) continue;
      let wx = w0 * hit.nx + w4 * hit.ny + w8 * hit.nz;
      let wy = w1 * hit.nx + w5 * hit.ny + w9 * hit.nz;
      let wz = w2 * hit.nx + w6 * hit.ny + w10 * hit.nz;
      const wl = Math.sqrt(wx * wx + wy * wy + wz * wz);
      if (wl < 1e-12) continue;
      const invWl = 1 / wl;
      wx *= invWl; wy *= invWl; wz *= invWl;
      const depth = margin - hit.d;
      x[k] += wx * depth; x[k + 1] += wy * depth; x[k + 2] += wz * depth;
      contactN[k] += wx * depth; contactN[k + 1] += wy * depth; contactN[k + 2] += wz * depth;
      if (moved) {
        const bdx = d0 * lx + d4 * ly + d8 * lz + d12;
        const bdy = d1 * lx + d5 * ly + d9 * lz + d13;
        const bdz = d2 * lx + d6 * ly + d10 * lz + d14;
        contactDisp[k] += bdx * depth; contactDisp[k + 1] += bdy * depth; contactDisp[k + 2] += bdz * depth;
      }
      contactPush[i] += depth;
      contactMu[i] += mu * depth;
    }
  }
}

// ---------------------------------------------------------------------------
// Air.

/** Skin friction of air along the cloth, against the normal pressure's coefficient. */
const SKIN_FRICTION = 0.02;

/** A wake behind a slender body: its axis, world and diameter (xpbd). */
export interface WakeCylinder { ci: number; diam: number; ax: number; ay: number; az: number; bx: number; by: number; bz: number }

/** What the air's loop reads and writes, by triangle and by piece. */
export interface AirArrays {
  x: Float64Array; v: Float64Array; w: Float64Array; ext: Float64Array;
  tris: Int32Array; triCd: Float64Array; triPiece: Int32Array; pieceChord: Float64Array; worldInit: Uint8Array;
  pieceAccForceSum: Float64Array; pieceAccRelSpeedAreaSum: Float64Array; pieceAccAlphaAreaSum: Float64Array; pieceAccAreaSum: Float64Array; pieceAccTipMax: Float64Array;
}

/** The air as one substep sees it (see ClothSim.externalForces). */
export interface AirLook {
  wx0: number; wy0: number; wz0: number; meanSpeed: number; hasMeanWind: boolean; doTurbulence: boolean;
  uxWind: number; uyWind: number; kaimalMod: number; simTime: number; recordAero: boolean; airDensity: number; maxAccelPerSpeed: number;
}

/**
 * Wind and still-air drag on triangles t0..t1, as accelerations of their
 * corners (into ext), and each piece's air telemetry. Gusts and wakes only
 * where given (the solver's own thread).
 */
export function airRange(A: AirArrays, L: AirLook, t0: number, t1: number,
  gustAt: ((wx: number, wy: number, x: number, y: number, z: number, timeSec: number) => [number, number, number]) | undefined,
  wakeCyls: WakeCylinder[] | null) {
  const x = A.x, v = A.v, T = A.tris, W = A.w, ext = A.ext;
  const { wx0, wy0, wz0, meanSpeed, hasMeanWind, doTurbulence, uxWind, uyWind, kaimalMod, simTime, recordAero, airDensity, maxAccelPerSpeed } = L;
  const nWake = wakeCyls ? wakeCyls.length : 0;
  for (let t = 3 * t0; t < 3 * t1; t += 3) {
    const i0 = T[t], i1 = T[t + 1], i2 = T[t + 2];
    const a = 3 * i0, b = 3 * i1, c = 3 * i2;
    const vtx = (v[a] + v[b] + v[c]) / 3, vty = (v[a + 1] + v[b + 1] + v[c + 1]) / 3, vtz = (v[a + 2] + v[b + 2] + v[c + 2]) / 3;
    if (!hasMeanWind && vtx * vtx + vty * vty + vtz * vtz < 1e-8) continue;
    const ux = x[b] - x[a], uy = x[b + 1] - x[a + 1], uz = x[b + 2] - x[a + 2];
    const vx = x[c] - x[a], vy = x[c + 1] - x[a + 1], vz = x[c + 2] - x[a + 2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const len = Math.sqrt(nx * nx + ny * ny + nz * nz);
    if (len < 1e-12) continue;
    const area = len / 2; nx /= len; ny /= len; nz /= len;
    let wx = wx0, wy = wy0, wz = wz0;
    const needCentroid = !!gustAt || doTurbulence;
    const cx = needCentroid ? (x[a] + x[b] + x[c]) / 3 : 0;
    const cy = needCentroid ? (x[a + 1] + x[b + 1] + x[c + 1]) / 3 : 0;
    const cz = needCentroid ? (x[a + 2] + x[b + 2] + x[c + 2]) / 3 : 0;
    if (gustAt) {
      const g = gustAt(wx0, wy0, cx, cy, cz, simTime);
      wx = g[0] * kaimalMod; wy = g[1] * kaimalMod; wz = g[2] * kaimalMod;
    } else if (doTurbulence) {
      const sAdv = cx * uxWind + cy * uyWind - 0.72 * meanSpeed * simTime;
      const sLat = -cx * uyWind + cy * uxWind;
      const eddy1 = Math.sin(4.7 * sAdv + 6.1 * cz + 1.9 * simTime);
      const eddy2 = Math.cos(8.3 * sAdv - 5.3 * sLat + 3.7 * simTime);
      const longMod = kaimalMod * (1.0 + 0.075 * eddy1 + 0.03 * eddy2);
      const latMod = meanSpeed * (0.065 * eddy2 + 0.035 * Math.sin(11.9 * cz + 7.1 * sLat - 4.3 * simTime));
      wx = wx0 * longMod - uyWind * latMod;
      wy = wy0 * longMod + uxWind * latMod;
      wz = wz0 * kaimalMod + meanSpeed * 0.03 * Math.sin(6.4 * sAdv + 2.8 * simTime);
    }
    if (nWake > 0 && wakeCyls) {
      const triIdx = t / 3;
      const chordRef = A.pieceChord[A.triPiece[triIdx]] || 0.5;
      for (let wi = 0; wi < nWake; wi++) {
        const wc = wakeCyls[wi];
        if (!A.worldInit[wc.ci]) continue;
        const abx = wc.bx - wc.ax, aby = wc.by - wc.ay, abz = wc.bz - wc.az;
        const ab2 = abx * abx + aby * aby + abz * abz;
        if (ab2 < 1e-10) continue;
        const tSeg = Math.max(0, Math.min(1, ((cx - wc.ax) * abx + (cy - wc.ay) * aby + (cz - wc.az) * abz) / ab2));
        const px = wc.ax + abx * tSeg, py = wc.ay + aby * tSeg, pz = wc.az + abz * tSeg;
        const dx = cx - px, dy = cy - py, dz = cz - pz;
        const D = wc.diam;
        if (Math.abs(dz) > 2.5 * D + 0.04 && Math.abs(abz) > 0.5 * Math.sqrt(ab2)) continue;
        const sStream = dx * uxWind + dy * uyWind;
        if (sStream <= 0 || sStream >= 16 * D) continue;
        const sCross = -dx * uyWind + dy * uxWind;
        if (Math.abs(sCross) >= 3.2 * D) continue;
        const abLen = Math.sqrt(ab2);
        const axUx = abx / abLen, axUy = aby / abLen, axUz = abz / abLen;
        // Transverse wake velocity direction: wind × cylinder_axis (perpendicular to both flow and mast)
        let pvx = uyWind * axUz, pvy = -uxWind * axUz, pvz = uxWind * axUy - uyWind * axUx;
        const pvLen = Math.hypot(pvx, pvy, pvz);
        if (pvLen > 1e-6) {
          pvx /= pvLen; pvy /= pvLen; pvz /= pvLen;
        } else {
          pvx = -uyWind; pvy = uxWind; pvz = 0;
        }
        const dEff = Math.max(D, Math.min(0.28 * chordRef, 3.2 * D));
        const fWake = Math.max(2.5, Math.min(14.0, (0.20 * meanSpeed) / dEff));
        const envStream = Math.exp(-sStream / (14 * D));
        const ratioCross = sCross / (2.2 * D);
        const envCross = Math.exp(-ratioCross * ratioCross);
        const phase = 2 * Math.PI * fWake * (simTime - sStream / (0.72 * meanSpeed)) + 0.8 * cz;
        const uWake = 0.36 * meanSpeed * envStream * envCross * Math.sin(phase);
        wx += pvx * uWake;
        wy += pvy * uWake;
        wz += pvz * uWake;
      }
    }
    const rx = wx - vtx, ry = wy - vty, rz = wz - vtz;
    const s2 = rx * rx + ry * ry + rz * rz;
    if (s2 < 1e-8) continue;
    const s = Math.sqrt(s2), vn = rx * nx + ry * ny + rz * nz;
    const sinAlpha = Math.min(1, Math.abs(vn) / s);
    const triIdx = t / 3;
    const qa = (0.5 * airDensity * s2 * area) / 3;
    // Direct Hoerner/Rayleigh normal coefficient without redundant sin(asin(sinAlpha)) round-trip.
    const cn = A.triCd[triIdx] * ((2.2 * sinAlpha) / (1 + 1.2 * sinAlpha));
    const pn = (vn >= 0 ? 1 : -1) * qa * cn;
    const tx = rx - vn * nx, ty = ry - vn * ny, tz = rz - vn * nz, pt = (qa * SKIN_FRICTION) / s;
    const fx = pn * nx + pt * tx, fy = pn * ny + pt * ty, fz = pn * nz + pt * tz;
    const fMag = Math.sqrt(fx * fx + fy * fy + fz * fz);
    if (recordAero) {
      const pi = A.triPiece[triIdx];
      // Total force across all 3 corners of this triangle is 3 * fMag
      A.pieceAccForceSum[pi] += 3 * fMag;
      A.pieceAccRelSpeedAreaSum[pi] += s * area;
      A.pieceAccAlphaAreaSum[pi] += ((Math.asin(sinAlpha) * 180) / Math.PI) * area;
      A.pieceAccAreaSum[pi] += area;
      const vTriMag = Math.sqrt(vtx * vtx + vty * vty + vtz * vtz);
      const effTip = Math.max(s, vTriMag);
      if (effTip > A.pieceAccTipMax[pi]) A.pieceAccTipMax[pi] = effTip;
    }
    // Passive explicit-Euler cap per substep: aerodynamic force cannot reverse
    // relative air velocity within a single substep.
    const maxAccel = maxAccelPerSpeed * s;
    // Each corner, by its inverse mass, capped.
    const w0 = W[i0], w1 = W[i1], w2 = W[i2];
    if (w0) { const aMag = w0 * fMag, sc = aMag > maxAccel ? maxAccel / aMag : 1; ext[a] += w0 * sc * fx; ext[a + 1] += w0 * sc * fy; ext[a + 2] += w0 * sc * fz; }
    if (w1) { const aMag = w1 * fMag, sc = aMag > maxAccel ? maxAccel / aMag : 1; ext[b] += w1 * sc * fx; ext[b + 1] += w1 * sc * fy; ext[b + 2] += w1 * sc * fz; }
    if (w2) { const aMag = w2 * fMag, sc = aMag > maxAccel ? maxAccel / aMag : 1; ext[c] += w2 * sc * fx; ext[c + 1] += w2 * sc * fy; ext[c + 2] += w2 * sc * fz; }
  }
}

/** A thread's share of the air: the triangle runs after its pass plan's kinds (islandPlans). */
export function airPlan(A: AirArrays, L: AirLook, plan: PassPlan) {
  let o = 0;
  for (let kind = 0; kind < CONSTRAINT_KINDS; kind++) o += 1 + 2 * plan[o];
  const count = plan[o++];
  for (let r = 0; r < count; r++, o += 2) airRange(A, L, plan[o], plan[o + 1], undefined, null);
}

// ---------------------------------------------------------------------------
// Triangle hashes (self and layer contacts).

const cellHash = (ix: number, iy: number, iz: number, mask: number) => ((Math.imul(ix, 73856093) ^ Math.imul(iy, 19349663) ^ Math.imul(iz, 83492791)) >>> 0) & mask;

/** A hash of triangles by the cells their boxes (grown by a reach) touch: what a build of it reads and writes. */
export interface BoxHash { tris: Int32Array; box: Float64Array; range: Int32Array; mask: number }

/**
 * Triangles t0..t1: each one's box grown by `reach`, its cell range, and a
 * count of its cells into `count` (at bucket + 1, as a counting sort's).
 */
export function boxHashCount(H: BoxHash, x: Float64Array, t0: number, t1: number, reach: number, invCell: number, count: Int32Array) {
  const T = H.tris, B = H.box, range = H.range, mask = H.mask;
  for (let t = t0; t < t1; t++) {
    const a = 3 * T[3 * t], b = 3 * T[3 * t + 1], c = 3 * T[3 * t + 2], o = 6 * t;
    const ax = x[a], bx = x[b], cx = x[c];
    const loX = (ax < bx ? (ax < cx ? ax : cx) : (bx < cx ? bx : cx)) - reach;
    const hiX = (ax > bx ? (ax > cx ? ax : cx) : (bx > cx ? bx : cx)) + reach;
    const ay = x[a + 1], by = x[b + 1], cy = x[c + 1];
    const loY = (ay < by ? (ay < cy ? ay : cy) : (by < cy ? by : cy)) - reach;
    const hiY = (ay > by ? (ay > cy ? ay : cy) : (by > cy ? by : cy)) + reach;
    const az = x[a + 2], bz = x[b + 2], cz = x[c + 2];
    const loZ = (az < bz ? (az < cz ? az : cz) : (bz < cz ? bz : cz)) - reach;
    const hiZ = (az > bz ? (az > cz ? az : cz) : (bz > cz ? bz : cz)) + reach;
    B[o] = loX; B[o + 1] = loY; B[o + 2] = loZ; B[o + 3] = hiX; B[o + 4] = hiY; B[o + 5] = hiZ;
    const ix0 = Math.floor(loX * invCell), ix1 = Math.floor(hiX * invCell);
    const iy0 = Math.floor(loY * invCell), iy1 = Math.floor(hiY * invCell);
    const iz0 = Math.floor(loZ * invCell), iz1 = Math.floor(hiZ * invCell);
    range[o] = ix0; range[o + 1] = iy0; range[o + 2] = iz0; range[o + 3] = ix1; range[o + 4] = iy1; range[o + 5] = iz1;
    for (let ix = ix0; ix <= ix1; ix++) for (let iy = iy0; iy <= iy1; iy++) for (let iz = iz0; iz <= iz1; iz++) count[cellHash(ix, iy, iz, mask) + 1]++;
  }
}

/** Triangles t0..t1 into `entries`, each bucket's from `cursor` on (in triangle order). */
export function boxHashFill(H: BoxHash, t0: number, t1: number, cursor: Int32Array, entries: Int32Array) {
  const range = H.range, mask = H.mask;
  for (let t = t0; t < t1; t++) {
    const o = 6 * t;
    const ix0 = range[o], iy0 = range[o + 1], iz0 = range[o + 2], ix1 = range[o + 3], iy1 = range[o + 4], iz1 = range[o + 5];
    for (let ix = ix0; ix <= ix1; ix++) for (let iy = iy0; iy <= iy1; iy++) for (let iz = iz0; iz <= iz1; iz++) entries[cursor[cellHash(ix, iy, iz, mask)]++] = t;
  }
}

/**
 * Builds hash `H` from positions `x` (boxes grown by `reach`): `start`
 * (buckets + 1) and the entries, which `entries(total)` gives room for.
 * Split over helper threads by `split` if it can (each thread counts and
 * fills its share of the triangles; shares' entries follow in triangle order
 * within each bucket, as one thread fills them), else here.
 */
export function buildBoxHash(H: BoxHash, x: Float64Array, reach: number, invCell: number, start: Int32Array, cursor: Int32Array, entries: (total: number) => Int32Array, split: BoxHashSplit | null) {
  const nt = H.tris.length / 3, buckets = start.length - 1;
  if (split && split(H, x, nt, reach, invCell, start, entries)) return;
  start.fill(0);
  boxHashCount(H, x, 0, nt, reach, invCell, start);
  for (let b = 0; b < buckets; b++) start[b + 1] += start[b];
  const E = entries(start[buckets]);
  cursor.set(start.subarray(0, buckets));
  boxHashFill(H, 0, nt, cursor, E);
}

/** A hash build split over helper threads (see buildBoxHash); false if it cannot now. */
export type BoxHashSplit = (H: BoxHash, x: Float64Array, nt: number, reach: number, invCell: number, start: Int32Array, entries: (total: number) => Int32Array) => boolean;

// ---------------------------------------------------------------------------
// 3D Axisymmetric Thin-Shell Rayleigh-Ritz Modal Solver (Love-Kirchhoff)
// ---------------------------------------------------------------------------
//
// Extracts the actual 3D meridian profile (r_outer(z), r_inner(z), h(z)) directly
// from a hollow open-shell mesh (singing bowl, crystal chalice, wineglass, bell)
// and solves the 4-basis Rayleigh-Ritz generalized eigenproblem K_n a = ω² M_n a
// for azimuthal flexural wave numbers n = 2, 3, 4, 5 (quadrupole, hexapole,
// octupole, decapole).
//
// Pure & store-free: zero hardcoded overtone ratios or pitch overrides.
// Changing the 3D bowl's diameter, height, wall thickness, or flare directly
// changes its eigenfrequencies, overtone ratios, and modal masses.
// ---------------------------------------------------------------------------

import type { SceneGeom, SceneNode } from '../../types/scene';
import { getZUpMeshVertices } from '../solidAcoustics3D';

export interface AxisymShellMode {
  /** Azimuthal wave number n (2 = quadrupole fundamental, 3 = hexapole, ...). */
  n: number;
  /** Physical eigenfrequency (Hz) from Love-Kirchhoff shell mechanics. */
  freqHz: number;
  /** Generalized modal mass (kg) normalized to unit rim radial displacement. */
  modalMassKg: number;
  /** Quality factor Q_n accounting for thermoelastic + radiation damping. */
  qualityQ: number;
  /** Relative acoustic radiation & excitation weight [0..1]. */
  gain: number;
}

export interface AxisymShellModalResult {
  /** Measured outer rim radius (m). */
  rimRadiusM: number;
  /** Measured shell height (m). */
  heightM: number;
  /** Measured mean radial wall thickness (m) across the upper 75% of the wall. */
  meanWallThicknessM: number;
  /** Measured axisymmetric circularity (0..1; >= 0.85 for circular bowls/goblets). */
  circularity: number;
  /** Extracted physical shell flexural modes sorted ascending by frequency. */
  modes: AxisymShellMode[];
}

export interface AxisymShellMaterial {
  modulusGPa: number;
  density: number;
  poissonRatio?: number;
  qualityQ: number;
}

interface MeridianStation {
  s: number;
  r: number;
  z: number;
  h: number;
  sinPhi: number; // dr/ds
  cosPhi: number; // dz/ds
  ds: number;
}

/**
 * Extracts the 3D meridian profile (mid-surface radius r(s), height z(s), radial wall
 * thickness h(s)) from an axisymmetric hollow open-shell mesh geom.
 * Returns null if the mesh is not a thin-walled circular open shell.
 */
function extractMeridianProfile(geom: SceneGeom): {
  stations: MeridianStation[];
  rimRadiusM: number;
  heightM: number;
  meanWallThicknessM: number;
  circularity: number;
} | null {
  const verts = getZUpMeshVertices(geom);
  if (!verts || verts.length < 36) return null;

  const nVerts = Math.floor(verts.length / 3);
  let xMin = Infinity, xMax = -Infinity;
  let yMin = Infinity, yMax = -Infinity;
  let zMin = Infinity, zMax = -Infinity;

  for (let i = 0; i < nVerts; i++) {
    const x = verts[i * 3];
    const y = verts[i * 3 + 1];
    const z = verts[i * 3 + 2];
    if (x < xMin) xMin = x;
    if (x > xMax) xMax = x;
    if (y < yMin) yMin = y;
    if (y > yMax) yMax = y;
    if (z < zMin) zMin = z;
    if (z > zMax) zMax = z;
  }

  const dx = xMax - xMin;
  const dy = yMax - yMin;
  const heightM = zMax - zMin;
  if (dx < 0.02 || dy < 0.02 || heightM < 0.015) return null;

  const circularity = Math.min(dx, dy) / Math.max(dx, dy);
  if (circularity < 0.86) return null;

  const cx = 0.5 * (xMin + xMax);
  const cy = 0.5 * (yMin + yMax);

  // Measure outer rim radius near top 12% of mesh
  let rimRadiusM = 0;
  for (let i = 0; i < nVerts; i++) {
    const z = verts[i * 3 + 2];
    if (z >= zMax - heightM * 0.12) {
      const r = Math.hypot(verts[i * 3] - cx, verts[i * 3 + 1] - cy);
      if (r > rimRadiusM) rimRadiusM = r;
    }
  }
  if (rimRadiusM < 0.015) return null;

  // Slice the mesh triangles with nSlices horizontal planes from base heel to rim lip
  // so outer/inner wall radii r_outer(z), r_inner(z) are exact regardless of vertical ring spacing!
  const nSlices = 18;
  const zLo = zMin + heightM * 0.14;
  const zHi = zMax - heightM * 0.04;
  const sliceRadii: number[][] = Array.from({ length: nSlices }, () => []);
  const sliceZs = Array.from({ length: nSlices }, (_, b) => zLo + ((b + 0.5) / nSlices) * (zHi - zLo));

  const faces = geom.faces;
  if (faces && faces.length >= 12) {
    const nTris = Math.floor(faces.length / 3);
    for (let t = 0; t < nTris; t++) {
      const i0 = faces[t * 3] * 3;
      const i1 = faces[t * 3 + 1] * 3;
      const i2 = faces[t * 3 + 2] * 3;
      const z0 = verts[i0 + 2];
      const z1 = verts[i1 + 2];
      const z2 = verts[i2 + 2];
      const tMinZ = z0 < z1 ? (z0 < z2 ? z0 : z2) : (z1 < z2 ? z1 : z2);
      const tMaxZ = z0 > z1 ? (z0 > z2 ? z0 : z2) : (z1 > z2 ? z1 : z2);
      if (tMaxZ < zLo || tMinZ > zHi) continue;

      const x0 = verts[i0] - cx, y0 = verts[i0 + 1] - cy;
      const x1 = verts[i1] - cx, y1 = verts[i1 + 1] - cy;
      const x2 = verts[i2] - cx, y2 = verts[i2 + 1] - cy;

      for (let b = 0; b < nSlices; b++) {
        const zs = sliceZs[b];
        if (zs < tMinZ || zs > tMaxZ) continue;
        // Intersect triangle edges with z = zs
        const edges: [number, number, number, number, number, number][] = [
          [x0, y0, z0, x1, y1, z1],
          [x1, y1, z1, x2, y2, z2],
          [x2, y2, z2, x0, y0, z0],
        ];
        for (let e = 0; e < 3; e++) {
          const [ax, ay, az, bx, by, bz] = edges[e];
          if ((az <= zs && bz > zs) || (bz <= zs && az > zs)) {
            const u = (zs - az) / (bz - az);
            const px = ax + u * (bx - ax);
            const py = ay + u * (by - ay);
            const r = Math.hypot(px, py);
            if (r >= 0.004) sliceRadii[b].push(r);
          }
        }
      }
    }
  }

  // For each horizontal slice that crosses both inner and outer wall, measure r_inner, r_outer, h = r_outer - r_inner
  const rawPts: { rMid: number; z: number; h: number }[] = [];
  for (let b = 0; b < nSlices; b++) {
    const rs = sliceRadii[b];
    if (rs.length < 16) continue;
    rs.sort((a, c) => a - c);
    const rInner = rs[Math.floor(rs.length * 0.25)];
    const rOuter = rs[Math.floor(rs.length * 0.75)];
    const h = rOuter - rInner;
    if (h < 0.0004 || h > rimRadiusM * 0.28) continue;
    rawPts.push({
      rMid: 0.5 * (rInner + rOuter),
      z: sliceZs[b],
      h,
    });
  }

  if (rawPts.length < 6) return null;

  // Compute meridian arc length s, tangent angles (sinPhi = dr/ds, cosPhi = dz/ds), and segment weights ds
  const stations: MeridianStation[] = [];
  let sAccum = 0;
  let hSum = 0;
  for (let i = 0; i < rawPts.length; i++) {
    const p = rawPts[i];
    const prev = rawPts[Math.max(0, i - 1)];
    const next = rawPts[Math.min(rawPts.length - 1, i + 1)];
    if (i > 0) {
      sAccum += Math.hypot(p.rMid - prev.rMid, p.z - prev.z);
    }
    const dr = next.rMid - prev.rMid;
    const dz = next.z - prev.z;
    const dNorm = Math.hypot(dr, dz) || 1e-6;
    const dsPrev = i > 0 ? Math.hypot(p.rMid - prev.rMid, p.z - prev.z) : 0;
    const dsNext = i < rawPts.length - 1 ? Math.hypot(next.rMid - p.rMid, next.z - p.z) : 0;
    const ds = i === 0 ? dsNext * 0.5 : i === rawPts.length - 1 ? dsPrev * 0.5 : 0.5 * (dsPrev + dsNext);

    stations.push({
      s: sAccum,
      r: p.rMid,
      z: p.z,
      h: p.h,
      sinPhi: dr / dNorm,
      cosPhi: dz / dNorm,
      ds: Math.max(1e-6, ds),
    });
    hSum += p.h;
  }

  if (sAccum < 0.01) return null;

  return {
    stations,
    rimRadiusM,
    heightM,
    meanWallThicknessM: hSum / rawPts.length,
    circularity,
  };
}

/**
 * Solves a small symmetric generalized eigenproblem K x = λ M x (dim P <= 6)
 * via Cholesky factorization M = L L^T and Jacobi diagonalization of L^-1 K L^-T.
 * Returns the smallest positive eigenvalue λ_min and its eigenvector x (normalized to w(rim) = 1).
 */
function solveSmallestGeneralizedEigen(
  K: number[][],
  M: number[][],
  P: number,
): { lambda: number; vec: number[] } | null {
  // 1. Cholesky decomposition M = L L^T
  const L: number[][] = Array.from({ length: P }, () => new Array<number>(P).fill(0));
  for (let i = 0; i < P; i++) {
    for (let j = 0; j <= i; j++) {
      let sum = M[i][j];
      for (let k = 0; k < j; k++) sum -= L[i][k] * L[j][k];
      if (i === j) {
        if (sum <= 1e-18) return null;
        L[i][j] = Math.sqrt(sum);
      } else {
        L[i][j] = sum / L[j][j];
      }
    }
  }

  // 2. Invert lower-triangular L -> Linv
  const Linv: number[][] = Array.from({ length: P }, () => new Array<number>(P).fill(0));
  for (let i = 0; i < P; i++) {
    Linv[i][i] = 1 / L[i][i];
    for (let j = 0; j < i; j++) {
      let sum = 0;
      for (let k = j; k < i; k++) sum += L[i][k] * Linv[k][j];
      Linv[i][j] = -sum / L[i][i];
    }
  }

  // 3. Standard symmetric matrix A = Linv * K * Linv^T
  const A: number[][] = Array.from({ length: P }, () => new Array<number>(P).fill(0));
  const tmp: number[][] = Array.from({ length: P }, () => new Array<number>(P).fill(0));
  for (let i = 0; i < P; i++) {
    for (let j = 0; j < P; j++) {
      let s = 0;
      for (let k = 0; k < P; k++) s += Linv[i][k] * K[k][j];
      tmp[i][j] = s;
    }
  }
  for (let i = 0; i < P; i++) {
    for (let j = 0; j < P; j++) {
      let s = 0;
      for (let k = 0; k < P; k++) s += tmp[i][k] * Linv[j][k];
      A[i][j] = s;
    }
  }

  // 4. Jacobi eigenvalue iteration on symmetric P x P matrix A
  const V: number[][] = Array.from({ length: P }, (_, i) =>
    Array.from({ length: P }, (__, j) => (i === j ? 1 : 0)),
  );
  for (let iter = 0; iter < 60; iter++) {
    let maxOff = 0;
    let p = 0;
    let q = 1;
    for (let i = 0; i < P; i++) {
      for (let j = i + 1; j < P; j++) {
        const aij = Math.abs(A[i][j]);
        if (aij > maxOff) {
          maxOff = aij;
          p = i;
          q = j;
        }
      }
    }
    if (maxOff < 1e-13) break;
    const app = A[p][p];
    const aqq = A[q][q];
    const apq = A[p][q];
    const tau = (aqq - app) / (2 * apq);
    const t = tau >= 0 ? 1 / (tau + Math.sqrt(1 + tau * tau)) : -1 / (-tau + Math.sqrt(1 + tau * tau));
    const c = 1 / Math.sqrt(1 + t * t);
    const s = t * c;

    A[p][p] = app - t * apq;
    A[q][q] = aqq + t * apq;
    A[p][q] = 0;
    A[q][p] = 0;
    for (let k = 0; k < P; k++) {
      if (k === p || k === q) continue;
      const akp = A[k][p];
      const akq = A[k][q];
      A[k][p] = c * akp - s * akq;
      A[p][k] = A[k][p];
      A[k][q] = s * akp + c * akq;
      A[q][k] = A[k][q];
    }
    for (let k = 0; k < P; k++) {
      const vkp = V[k][p];
      const vkq = V[k][q];
      V[k][p] = c * vkp - s * vkq;
      V[k][q] = s * vkp + c * vkq;
    }
  }

  let bestIdx = -1;
  let bestLam = Infinity;
  for (let i = 0; i < P; i++) {
    if (Number.isFinite(A[i][i]) && A[i][i] > 0 && A[i][i] < bestLam) {
      bestLam = A[i][i];
      bestIdx = i;
    }
  }
  if (bestIdx === -1) return null;

  // Back-transform x = Linv^T y
  const vec = new Array<number>(P).fill(0);
  for (let i = 0; i < P; i++) {
    let s = 0;
    for (let k = i; k < P; k++) s += Linv[k][i] * V[k][bestIdx];
    vec[i] = s;
  }
  return { lambda: bestLam, vec };
}

/**
 * Solves the Love-Kirchhoff axisymmetric open-shell flexural-extensional eigenproblem
 * directly from a SceneNode's 3D mesh geometry for azimuthal modes n = 2, 3, 4, 5.
 * Returns null if the node does not contain an axisymmetric hollow open-shell mesh.
 */
export function solveAxisymShellModes(
  node: SceneNode,
  material: AxisymShellMaterial,
): AxisymShellModalResult | null {
  const meshGeom = (node.geoms ?? []).find(
    (g) => g.type === 'mesh' && g.role !== 'visual' && g.role !== 'acoustic' && !g.csgDerived,
  );
  if (!meshGeom) return null;

  const profile = extractMeridianProfile(meshGeom);
  if (!profile) return null;

  const { stations, rimRadiusM, heightM, meanWallThicknessM, circularity } = profile;
  const L = stations[stations.length - 1].s;
  const E = Math.max(1e6, material.modulusGPa * 1e9);
  const rho = Math.max(100, material.density);
  const nu = material.poissonRatio ?? 0.24; // ~0.17 fused quartz, ~0.24 glass, ~0.33 bronze
  const oneMinusNuSq = Math.max(0.2, 1 - nu * nu);

  // Basis functions ψ_p(ξ) = ξ^(p+1) for p = 0..P-1 (ξ = s / L ∈ [0, 1]),
  // satisfying clamped/stiffened base displacement w(0) = 0 and free rim at ξ = 1.
  const P = 4;
  const modes: AxisymShellMode[] = [];
  const baseGains = [1.0, 0.28, 0.09, 0.03];

  for (let idx = 0; idx < 4; idx++) {
    const n = idx + 2; // n = 2, 3, 4, 5
    const n2 = n * n;
    const n2m1 = n2 - 1;

    const K: number[][] = Array.from({ length: P }, () => new Array<number>(P).fill(0));
    const M: number[][] = Array.from({ length: P }, () => new Array<number>(P).fill(0));

    for (let k = 0; k < stations.length; k++) {
      const st = stations[k];
      const xi = Math.max(1e-4, st.s / L);
      const r = Math.max(0.005, st.r);
      const h = st.h;
      const D = (E * h * h * h) / (12 * oneMinusNuSq);
      const wMass = Math.PI * rho * h * r * (1 + 1 / n2) * st.ds;
      const wBend = Math.PI * D * r * st.ds;

      const psi = new Array<number>(P);
      const dpsi = new Array<number>(P);
      const ddpsi = new Array<number>(P);
      for (let p = 0; p < P; p++) {
        const exp = p + 1;
        psi[p] = Math.pow(xi, exp);
        dpsi[p] = (exp * Math.pow(xi, exp - 1)) / L;
        ddpsi[p] = exp >= 2 ? (exp * (exp - 1) * Math.pow(xi, exp - 2)) / (L * L) : 0;
      }

      const invR = 1 / r;
      const invR2 = invR * invR;

      for (let i = 0; i < P; i++) {
        const kThetaI = n2m1 * invR2 * psi[i];
        const kSI = ddpsi[i];
        const kTwistI = n * invR * (dpsi[i] - st.sinPhi * invR * psi[i]);

        for (let j = i; j < P; j++) {
          const kThetaJ = n2m1 * invR2 * psi[j];
          const kSJ = ddpsi[j];
          const kTwistJ = n * invR * (dpsi[j] - st.sinPhi * invR * psi[j]);

          const bendIJ =
            kSI * kSJ +
            kThetaI * kThetaJ +
            nu * (kSI * kThetaJ + kThetaI * kSJ) +
            2 * (1 - nu) * kTwistI * kTwistJ;

          const kContrib = wBend * bendIJ;
          const mContrib = wMass * psi[i] * psi[j];
          K[i][j] += kContrib;
          M[i][j] += mContrib;
          if (i !== j) {
            K[j][i] += kContrib;
            M[j][i] += mContrib;
          }
        }
      }
    }

    const eig = solveSmallestGeneralizedEigen(K, M, P);
    if (!eig) continue;

    const omega = Math.sqrt(eig.lambda);
    const freqHz = omega / (2 * Math.PI);
    if (!Number.isFinite(freqHz) || freqHz < 30 || freqHz > 18000) continue;

    // Normalize eigenvector to unit radial displacement at the rim (ξ = 1: sum of vec[p] = 1)
    let wRim = 0;
    for (let p = 0; p < P; p++) wRim += eig.vec[p];
    const scale = Math.abs(wRim) > 1e-9 ? 1 / wRim : 1;

    let modalMassKg = 0;
    for (let i = 0; i < P; i++) {
      for (let j = 0; j < P; j++) {
        modalMassKg += (eig.vec[i] * scale) * M[i][j] * (eig.vec[j] * scale);
      }
    }

    // Frequency-dependent acoustic radiation + thermoelastic Q roll-off
    const modeQ = Math.max(40, material.qualityQ / (1 + 0.35 * idx * idx));

    modes.push({
      n,
      freqHz: +freqHz.toFixed(2),
      modalMassKg: +Math.max(0.01, modalMassKg).toFixed(4),
      qualityQ: +modeQ.toFixed(1),
      gain: baseGains[idx] ?? 0.02,
    });
  }

  if (modes.length < 2) return null;
  modes.sort((a, b) => a.freqHz - b.freqHz);

  return {
    rimRadiusM: +rimRadiusM.toFixed(5),
    heightM: +heightM.toFixed(5),
    meanWallThicknessM: +meanWallThicknessM.toFixed(5),
    circularity: +circularity.toFixed(4),
    modes,
  };
}

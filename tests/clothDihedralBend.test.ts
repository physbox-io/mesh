import { describe, expect, it } from 'vitest';
import { BEND_DAMP_TAU, solveBendsRange, type ConstraintArrays } from '../src/utils/cloth/clothKernels';
import { CLOTH_MATERIALS } from '../src/utils/cloth/clothMesh';
import type { ClothModel } from '../src/utils/cloth/clothModel';
import { ClothSim } from '../src/utils/cloth/xpbd';

function makeSingleBendArrays(x: Float64Array, w: Float64Array, alpha: number, rest: number, prevTheta = dihedralAngle(x)): ConstraintArrays {
  const f0 = () => new Float64Array(0);
  const i0 = () => new Int32Array(0);
  return {
    x,
    w,
    edges: i0(), edgeRest: f0(), edgeMin: f0(), edgeAlpha: f0(), edgeLambda: f0(),
    elastics: i0(), elasticFlat: f0(), elasticRest: f0(), elasticAlpha: f0(), elasticLambda: f0(),
    limits: i0(), limitRest: f0(),
    rodLinks: i0(), rodLinkRest: f0(),
    rodBends: i0(), rodBendRest: f0(), rodBendAlpha: f0(), rodBendLambda: f0(), rodBendDir: f0(),
    bends: Int32Array.of(0, 1, 2, 3),
    bendWeights: new Float64Array(4),
    bendAlpha: Float64Array.of(alpha),
    bendRest: Float64Array.of(rest),
    bendSign: Int8Array.of(rest === 0 ? 0 : rest > 0 ? 1 : -1),
    bendLambda: new Float64Array(1),
    bendCurC: Float64Array.of(prevTheta),
  };
}

function dihedralAngle(x: Float64Array): number {
  const ex = x[3] - x[0], ey = x[4] - x[1], ez = x[5] - x[2];
  const e1x = x[6] - x[0], e1y = x[7] - x[1], e1z = x[8] - x[2];
  const e2x = x[9] - x[0], e2y = x[10] - x[1], e2z = x[11] - x[2];
  const n1x = ey * e1z - ez * e1y, n1y = ez * e1x - ex * e1z, n1z = ex * e1y - ey * e1x;
  const n2x = e2y * ez - e2z * ey, n2y = e2z * ex - e2x * ez, n2z = e2x * ey - e2y * ex;
  const l = Math.hypot(ex, ey, ez);
  const l1 = Math.hypot(n1x, n1y, n1z), l2 = Math.hypot(n2x, n2y, n2z);
  const u1x = n1x / l1, u1y = n1y / l1, u1z = n1z / l1;
  const u2x = n2x / l2, u2y = n2y / l2, u2z = n2z / l2;
  const cosT = u1x * u2x + u1y * u2y + u1z * u2z;
  const cx = u2y * u1z - u2z * u1y, cy = u2z * u1x - u2x * u1z, cz = u2x * u1y - u2y * u1x;
  const sinT = (cx * ex + cy * ey + cz * ez) / l;
  return Math.atan2(sinT, cosT);
}

describe('XPBD dihedral-angle bending', () => {
  it('matches Bergou isometric quadratic bending identically at small angles on an asymmetric stencil', () => {
    // General non-symmetric triangle pair: shared edge along Y, different altitudes & projections
    const L = 0.04;
    const h1 = 0.031, t1 = 0.27;
    const h2 = 0.047, t2 = 0.73;
    const theta = 0.005; // small angle (rad)
    const xFlat = Float64Array.of(
      0, 0, 0,
      0, L, 0,
      -h1, t1 * L, 0,
      h2, t2 * L, 0,
    );
    const xBent = Float64Array.of(
      0, 0, 0,
      0, L, 0,
      -h1, t1 * L, 0,
      h2 * Math.cos(theta), t2 * L, h2 * Math.sin(theta),
    );
    const w = Float64Array.of(120, 95, 140, 110);
    const A = 0.5 * L * (h1 + h2);
    const B = 2.5e-4; // N*m bending rigidity
    const h = 1 / 600;
    const h2dt = h * h;

    // 1. Dihedral XPBD step with alpha_dih = A / (3 B L^2)
    const xDih = Float64Array.from(xBent);
    const S = makeSingleBendArrays(xDih, w, A / (3 * B * L * L), 0);
    solveBendsRange(S, 0, 1, h2dt);

    // 2. Reference Bergou isometric quadratic bending step with alpha_iso = A / (3 B)
    const cot = (ux: number, uy: number, vx: number, vy: number) => (ux * vx + uy * vy) / Math.abs(ux * vy - uy * vx);
    const e0x = xFlat[3] - xFlat[0], e0y = xFlat[4] - xFlat[1];
    const e1x = xFlat[6] - xFlat[0], e1y = xFlat[7] - xFlat[1];
    const e2x = xFlat[9] - xFlat[0], e2y = xFlat[10] - xFlat[1];
    const e3x = xFlat[6] - xFlat[3], e3y = xFlat[7] - xFlat[4];
    const e4x = xFlat[9] - xFlat[3], e4y = xFlat[10] - xFlat[4];
    const c01 = cot(e0x, e0y, e1x, e1y), c02 = cot(e0x, e0y, e2x, e2y);
    const c03 = cot(-e0x, -e0y, e3x, e3y), c04 = cot(-e0x, -e0y, e4x, e4y);
    const K = [c03 + c04, c01 + c02, -c01 - c03, -c02 - c04];
    const vx = K[0] * xBent[0] + K[1] * xBent[3] + K[2] * xBent[6] + K[3] * xBent[9];
    const vy = K[0] * xBent[1] + K[1] * xBent[4] + K[2] * xBent[7] + K[3] * xBent[10];
    const vz = K[0] * xBent[2] + K[1] * xBent[5] + K[2] * xBent[8] + K[3] * xBent[11];
    const cm = Math.hypot(vx, vy, vz);
    const denIso = w[0] * K[0] ** 2 + w[1] * K[1] ** 2 + w[2] * K[2] ** 2 + w[3] * K[3] ** 2;
    const atIso = (A / (3 * B)) / h2dt;
    const gamma = BEND_DAMP_TAU / h;
    const dlIso = -cm / ((1 + gamma) * denIso + atIso);
    const xIso = Float64Array.from(xBent);
    for (let i = 0; i < 4; i++) {
      const f = w[i] * K[i] * dlIso / cm;
      xIso[3 * i] += f * vx;
      xIso[3 * i + 1] += f * vy;
      xIso[3 * i + 2] += f * vz;
    }

    // Verify exact small-angle match on every particle's displacement (within O(theta^2) < 1e-4)
    for (let i = 0; i < 4; i++) {
      const dzDih = xDih[3 * i + 2] - xBent[3 * i + 2];
      const dzIso = xIso[3 * i + 2] - xBent[3 * i + 2];
      expect(Math.abs(dzDih)).toBeGreaterThan(1e-9);
      expect(Math.abs(dzDih - dzIso) / Math.abs(dzIso)).toBeLessThan(1e-4);
    }
  });

  it('produces purely normal unfolding with zero in-plane crushing at a 180-deg fold', () => {
    const L = 0.05;
    // Flat cloth (rest = 0) folded to 179.5 deg: tri 1 in z=0, tri 2 folded back over tri 1
    const ang = (179.5 * Math.PI) / 180;
    const x = Float64Array.of(
      0, 0, 0,
      0, L, 0,
      -L, L / 2, 0,
      L * Math.cos(ang), L / 2, L * Math.sin(ang),
    );
    const xBefore = Float64Array.from(x);
    // Fix shared edge (0, 1) and opposite vertex 2; let folded flap vertex 3 move
    const w = Float64Array.of(0, 0, 0, 500);
    const S = makeSingleBendArrays(x, w, 1e-3, 0);
    solveBendsRange(S, 0, 1, (1 / 600) ** 2);

    const dx = x[9] - xBefore[9], dy = x[10] - xBefore[10], dz = x[11] - xBefore[11];
    const disp = Math.hypot(dx, dy, dz);
    expect(disp).toBeGreaterThan(1e-5);
    // Unit normal of tri 2 at angle ang is (-sin(ang), 0, cos(ang)); radial (in-plane) is (cos(ang), 0, sin(ang))
    const inPlane = dx * Math.cos(ang) + dz * Math.sin(ang);
    const outOfPlane = -dx * Math.sin(ang) + dz * Math.cos(ang);
    expect(Math.abs(inPlane) / disp).toBeLessThan(1e-12); // ZERO in-plane membrane crushing!
    expect(Math.abs(dy) / disp).toBeLessThan(1e-12);
    expect(outOfPlane).toBeLessThan(0); // Unfolds away from tri 1 (decreasing theta toward 0)
    expect(dihedralAngle(x)).toBeLessThan(ang);
  });

  it('has zero discontinuous sign-flip across theta = 180.1 deg on a pressed 175-deg fold', () => {
    const L = 0.05;
    const restTheta = (175 * Math.PI) / 180;
    const w = Float64Array.of(0, 0, 0, 500);
    const stepAt = (deg: number) => {
      const ang = (deg * Math.PI) / 180;
      const x = Float64Array.of(
        0, 0, 0,
        0, L, 0,
        -L, L / 2, 0,
        L * Math.cos(ang), L / 2, L * Math.sin(ang),
      );
      const x0 = Float64Array.from(x);
      const S = makeSingleBendArrays(x, w, 1e-2, restTheta);
      solveBendsRange(S, 0, 1, (1 / 600) ** 2);
      return [x[9] - x0[9], x[10] - x0[10], x[11] - x0[11]];
    };
    const d179_9 = stepAt(179.9);
    const d180_1 = stepAt(180.1);
    // Both must push in the same direction (positive Z, restoring 180 -> 175 deg) with continuous magnitude!
    expect(d179_9[2]).toBeGreaterThan(1e-6);
    expect(d180_1[2]).toBeGreaterThan(1e-6);
    const ratio = d180_1[2] / d179_9[2];
    // Error is 5.1 deg vs 4.9 deg -> ratio should be ~5.1/4.9 = 1.041
    expect(ratio).toBeGreaterThan(1.0);
    expect(ratio).toBeLessThan(1.1);
  });

  it('unfolds a 180-deg folded generic flat-cut cloth sheet without membrane crushing or NaNs', () => {
    // 4x2 grid (10 particles, 2 columns of quads folded 180 deg along the center hinge line x=0)
    const L = 0.04;
    const cols = 5, rows = 3; // x index 0..4, hinge at c=2
    const x0 = new Float64Array(3 * cols * rows);
    const invMass = new Float64Array(cols * rows);
    const id = (c: number, r: number) => r * cols + c;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const idx = id(c, r);
        const flatX = (c - 2) * L;
        // Fold the c > 2 half 179 deg back over the c < 2 half!
        const foldAng = (179 * Math.PI) / 180;
        const px = c <= 2 ? flatX : flatX * Math.cos(foldAng);
        const pz = c <= 2 ? 0 : flatX * Math.sin(foldAng);
        x0[3 * idx] = px; x0[3 * idx + 1] = r * L; x0[3 * idx + 2] = pz;
        invMass[idx] = c <= 2 ? 0 : 200; // pin left half + crease, let folded right half unfold freely
      }
    }
    const tris: number[] = [];
    const edgeSet = new Map<string, [number, number, number]>();
    const addEdge = (a: number, b: number) => {
      const k = a < b ? `${a},${b}` : `${b},${a}`;
      if (edgeSet.has(k)) return;
      const ca = a % cols, ra = Math.floor(a / cols), cb = b % cols, rb = Math.floor(b / cols);
      edgeSet.set(k, [a, b, Math.hypot((ca - cb) * L, (ra - rb) * L)]);
    };
    for (let r = 0; r < rows - 1; r++) {
      for (let c = 0; c < cols - 1; c++) {
        const a = id(c, r), b = id(c + 1, r), d = id(c, r + 1), e = id(c + 1, r + 1);
        tris.push(a, b, e, a, e, d);
        addEdge(a, b); addEdge(b, e); addEdge(e, a); addEdge(e, d); addEdge(d, a);
      }
    }
    const edges: number[] = [], edgeRest: number[] = [], edgeMin: number[] = [], edgeStiffness: number[] = [];
    for (const [a, b, len] of edgeSet.values()) {
      edges.push(a, b); edgeRest.push(len); edgeMin.push(len); edgeStiffness.push(1);
    }
    // Build flat-rest dihedral bends across all interior edges
    const opp = new Map<string, { a: number; b: number; o: number[] }>();
    for (let t = 0; t < tris.length; t += 3) for (let e = 0; e < 3; e++) {
      const a = tris[t + e], b = tris[t + ((e + 1) % 3)], o = tris[t + ((e + 2) % 3)];
      const k = a < b ? `${a},${b}` : `${b},${a}`;
      const entry = opp.get(k) ?? opp.set(k, { a, b, o: [] }).get(k)!;
      entry.o.push(o);
    }
    const bends: number[] = [], bendWeights: number[] = [], bendArea: number[] = [], bendEdgeLen: number[] = [], bendRest: number[] = [];
    for (const { a, b, o } of opp.values()) {
      if (o.length !== 2) continue;
      const ca = a % cols, ra = Math.floor(a / cols), cb = b % cols, rb = Math.floor(b / cols);
      const len = Math.hypot((ca - cb) * L, (ra - rb) * L);
      bends.push(a, b, o[0], o[1]);
      bendWeights.push(0, 0, 0, 0);
      bendArea.push(L * L);
      bendEdgeLen.push(len);
      bendRest.push(0); // flat rest!
    }
    const model: ClothModel = {
      name: 'foldedSheet',
      material: CLOTH_MATERIALS.canvas,
      layer: 0, outward: false, selfCollide: false, sewTime: 0,
      x0, invMass, tris, edges, edgeRest, edgeMin, edgeStiffness,
      elastics: [], elasticRest: [], elasticFlat: [], elasticAlpha: [],
      bends, bendWeights, bendArea, bendEdgeLen, bendRest,
      limits: [], limitRest: [], stitches: [], tacks: [], ties: [],
      groups: [{ name: 'foldedSheet__g', rgba: [1, 1, 1, 1], material: 'canvas', particles: Array.from({ length: cols * rows }, (_, i) => i), tris }],
    };
    const sim = new ClothSim([model], []);
    sim.advance(0.6, { gravity: [0, 0, 0], wind: [0, 0, 0], airDensity: 1.225 });
    // All coordinates finite, edge strain < 2%, and folded right edge unfolded past x = 0 toward +2*L
    for (let i = 0; i < sim.x.length; i++) expect(Number.isFinite(sim.x[i])).toBe(true);
    let maxStrain = 0;
    for (let k = 0; k < edgeRest.length; k++) {
      const a = 3 * edges[2 * k], b = 3 * edges[2 * k + 1];
      const len = Math.hypot(sim.x[a] - sim.x[b], sim.x[a + 1] - sim.x[b + 1], sim.x[a + 2] - sim.x[b + 2]);
      maxStrain = Math.max(maxStrain, Math.abs(len - edgeRest[k]) / edgeRest[k]);
    }
    expect(maxStrain).toBeLessThan(0.02);
    // Right edge (c = 4, r = 1) started at x ≈ -2L = -0.08 and should have unfolded well toward +x
    expect(sim.x[3 * id(4, 1)]).toBeGreaterThan(0);
  });

  it('damps stiff bent hinge oscillations cleanly via implicit Rayleigh bending damping without shifting equilibrium', () => {
    // Stiff puffer-like hinge: thickness = 2.2 mm, E = 1.5e7 Pa, zero global velocity damping
    // so all angular dissipation comes strictly from implicit XPBD Rayleigh bending damping.
    const L = 0.04;
    const restTheta = (60 * Math.PI) / 180;
    const startTheta = restTheta + (45 * Math.PI) / 180; // 45 deg perturbation -> 105 deg
    const xEq = Float64Array.of(
      0, 0, 0,
      0, L, 0,
      -L, L / 2, 0,
      L * Math.cos(restTheta), L / 2, L * Math.sin(restTheta),
    );
    const triArea = 0.5 * L * L;
    const density = 0.35; // kg/m^2
    const mFlap = (density * triArea) / 3;
    const invMass = Float64Array.of(0, 0, 0, 1 / mFlap);
    const tris = [0, 1, 2, 0, 3, 1];
    const edgePairs: [number, number][] = [[0, 1], [1, 2], [2, 0], [0, 3], [3, 1]];
    const edges: number[] = [], edgeRest: number[] = [], edgeMin: number[] = [], edgeStiffness: number[] = [];
    for (const [a, b] of edgePairs) {
      edges.push(a, b);
      const len = Math.hypot(xEq[3 * a] - xEq[3 * b], xEq[3 * a + 1] - xEq[3 * b + 1], xEq[3 * a + 2] - xEq[3 * b + 2]);
      edgeRest.push(len); edgeMin.push(len); edgeStiffness.push(1);
    }
    const stiffMat = {
      ...CLOTH_MATERIALS.canvas,
      young: 1.5e7,
      thickness: 0.0022,
      density,
      damping: 0,
    };
    const model: ClothModel = {
      name: 'stiffHinge',
      material: stiffMat,
      layer: 0, outward: false, selfCollide: false, sewTime: 0,
      x0: Float64Array.from(xEq), invMass, tris, edges, edgeRest, edgeMin, edgeStiffness,
      elastics: [], elasticRest: [], elasticFlat: [], elasticAlpha: [],
      bends: [0, 1, 2, 3],
      bendWeights: [0, 0, 0, 0],
      bendArea: [2 * triArea],
      bendEdgeLen: [L],
      bendRest: [restTheta],
      limits: [], limitRest: [], stitches: [], tacks: [], ties: [],
      groups: [{ name: 'stiffHinge__g', rgba: [1, 1, 1, 1], material: 'canvas', particles: [0, 1, 2, 3], tris }],
    };

    // 1. Static equilibrium check: at theta === restTheta and dTheta === 0, damping exerts zero force.
    const xEqCopy = Float64Array.from(xEq);
    const sEq = makeSingleBendArrays(xEqCopy, invMass, 1e-4, restTheta, restTheta);
    solveBendsRange(sEq, 0, 1, (1 / 600) ** 2);
    for (let i = 0; i < xEq.length; i++) expect(xEqCopy[i]).toBe(xEq[i]);

    // 2. Dynamic release in ClothSim: settle at restTheta first, then perturb flap by +45 deg
    // and track envelope amplitude |theta - restTheta| over 0.4 s in 8 windows of 0.05 s.
    const sim = new ClothSim([model], []);
    const env = { gravity: [0, 0, 0] as [number, number, number], wind: [0, 0, 0] as [number, number, number], airDensity: 0 };
    sim.advance(1 / 600, env); // completes initial settleNow() at restTheta
    sim.x[9] = L * Math.cos(startTheta);
    sim.x[10] = L / 2;
    sim.x[11] = L * Math.sin(startTheta);

    const windowMaxErr: number[] = [];
    for (let wIdx = 0; wIdx < 8; wIdx++) {
      let maxErr = 0;
      for (let sub = 0; sub < 30; sub++) {
        sim.advance(1 / 600, env);
        const err = Math.abs(dihedralAngle(sim.x) - restTheta);
        if (err > maxErr) maxErr = err;
      }
      windowMaxErr.push(maxErr);
    }

    // Envelope must decay monotonically across windows and settle cleanly to restTheta.
    for (let i = 1; i < windowMaxErr.length; i++) {
      expect(windowMaxErr[i]).toBeLessThanOrEqual(windowMaxErr[i - 1] + 1e-6);
    }
    expect(windowMaxErr[0]).toBeGreaterThan(0.1); // started at 45 deg perturbation
    expect(windowMaxErr[windowMaxErr.length - 1]).toBeLessThan(0.01); // settled within 0.6 deg of restTheta
    expect(Math.abs(dihedralAngle(sim.x) - restTheta)).toBeLessThan(0.005);
  });
});

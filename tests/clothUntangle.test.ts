// Untangling (utils/cloth/clothUntangle): a sheet with a bump pushed up
// through a flat sheet meets it along a closed contour; shrinking the
// contour parts them, with nothing but contour steps.

import { describe, it, expect } from 'vitest';
import { contourStep, edgeStep, findCrossings, regionStep, untangleMesh } from '../src/utils/cloth/clothUntangle';

/** n x n grids of spacing h, each offset so no edge lies exactly over another: z(i, j) per sheet. */
function stack(n: number, h: number, zs: ((i: number, j: number) => number)[]) {
  const x: number[] = [], tris: number[] = [];
  zs.forEach((z, k) => {
    const base = k * n * n, off = 0.37 * h * k;
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) x.push((i - (n - 1) / 2) * h + off, (j - (n - 1) / 2) * h + 0.7 * off, z(i, j));
    for (let i = 0; i + 1 < n; i++) for (let j = 0; j + 1 < n; j++) { const a = base + i * n + j, b = a + n, c = a + 1, d = b + 1; tris.push(a, b, d, a, d, c); }
  });
  return { x: Float64Array.from(x), tris: Int32Array.from(tris), n: zs.length * n * n };
}

function untangleAlone(x: Float64Array, tris: Int32Array, n: number, step: number, most: number) {
  const m = untangleMesh(n, tris, []);
  const w = new Float64Array(n).fill(1);
  const dx = new Float64Array(3 * n), count = new Float64Array(n);
  const before = findCrossings(x, m).length;
  let steps = 0, left = before, peak = before;
  for (; steps < most && left; steps++) {
    contourStep(x, w, m, findCrossings(x, m), step, dx, count);
    for (let k = 0; k < dx.length; k++) x[k] += dx[k];
    left = findCrossings(x, m).length;
    peak = Math.max(peak, left);
  }
  return { before, left, steps, peak };
}

/** Two n x n grids of spacing h: a flat one at z = 0, and above it one whose middle bulges `bump` up through it from `below`. */
function sheets(n: number, h: number, below: number, bump: number) {
  const x: number[] = [], tris: number[] = [];
  const grid = (z: (i: number, j: number) => number, base: number, off: number) => {
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) x.push((i - (n - 1) / 2) * h + off, (j - (n - 1) / 2) * h + 0.7 * off, z(i, j));
    for (let i = 0; i + 1 < n; i++) for (let j = 0; j + 1 < n; j++) {
      const a = base + i * n + j, b = a + n, c = a + 1, d = b + 1;
      tris.push(a, b, d, a, d, c);
    }
  };
  // The bump's grid offset from the sheet's, so no edge lies exactly over another.
  grid(() => 0, 0, 0);
  const r0 = ((n - 1) / 2) * h;
  grid((i, j) => {
    const r = Math.hypot((i - (n - 1) / 2) * h, (j - (n - 1) / 2) * h) / r0;
    return -below + bump * Math.max(0, 1 - r * r);
  }, n * n, 0.37 * h);
  return { x: Float64Array.from(x), tris: Int32Array.from(tris), n: 2 * n * n };
}

describe('untangling', () => {
  it('parts a bump pushed up through a sheet by shrinking where they cross', () => {
    const { x, tris, n } = sheets(21, 0.01, 0.004, 0.012);
    const m = untangleMesh(n, tris, []);
    const w = new Float64Array(n).fill(1);
    const dx = new Float64Array(3 * n), count = new Float64Array(n);
    const before = findCrossings(x, m).length;
    let steps = 0, left = before;
    for (; steps < 200 && left; steps++) {
      contourStep(x, w, m, findCrossings(x, m), 0.0005, dx, count);
      for (let k = 0; k < dx.length; k++) x[k] += dx[k];
      left = findCrossings(x, m).length;
    }
    console.log(`bump through a sheet: ${before} crossings, ${left} after ${steps} steps`);
    expect(before).toBeGreaterThan(10);
    expect(left).toBe(0);
  });

  // Pleats: layers a millimetre apart. The middle one's bump is through the
  // top one; parting them must not push either through the bottom one.
  it('parts a bump through the top of three layers a millimetre apart without crossing the third', () => {
    const n = 21, h = 0.01, r0 = ((n - 1) / 2) * h;
    const bump = (i: number, j: number) => Math.max(0, 1 - (Math.hypot((i - (n - 1) / 2) * h, (j - (n - 1) / 2) * h) / r0) ** 2);
    const { x, tris, n: np } = stack(n, h, [() => 0, (i, j) => -0.0005 + 0.002 * bump(i, j), () => -0.001]);
    const r = untangleAlone(x, tris, np, 0.0002, 400);
    console.log(`three layers: ${r.before} crossings, ${r.left} after ${r.steps} steps, most on the way ${r.peak}`);
    expect(r.before).toBeGreaterThan(10);
    expect(r.left).toBe(0);
    expect(r.peak).toBeLessThanOrEqual(r.before);
  });

  // A strap dipped down through a sheet and back up: two lines across the
  // strap, each ending at its edges, with no inside for contours to shrink
  // toward; the length of strap between them, the shorter, is moved back up
  // through.
  it('parts a strap dipped through a sheet by moving the length through it back', () => {
    const n = 21, h = 0.01, x: number[] = [], tris: number[] = [];
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) x.push((i - 10) * h, (j - 10) * h, 0);
    for (let i = 0; i + 1 < n; i++) for (let j = 0; j + 1 < n; j++) { const a = i * n + j, b = a + n, c = a + 1, d = b + 1; tris.push(a, b, d, a, d, c); }
    const base = n * n, L = 21, W = 3;
    for (let i = 0; i < L; i++) for (let j = 0; j < W; j++) { const u = (i - (L - 1) / 2) * h + 0.0037, r = u / 0.03; x.push(u, (j - 1) * 0.008 + 0.0026, 0.006 - 0.014 * Math.max(0, 1 - r * r)); }
    for (let i = 0; i + 1 < L; i++) for (let j = 0; j + 1 < W; j++) { const a = base + i * W + j, b = a + W, c = a + 1, d = b + 1; tris.push(a, b, d, a, d, c); }
    const N = x.length / 3, T = Int32Array.from(tris), m = untangleMesh(N, T, []);
    const w = new Float64Array(N).fill(1), dx = new Float64Array(3 * N), count = new Float64Array(N);
    const run = (step: typeof contourStep) => {
      const X = Float64Array.from(x);
      let left = findCrossings(X, m).length;
      for (let s = 0; s < 200 && left; s++) { step(X, w, m, findCrossings(X, m), 0.0005, dx, count); for (let k = 0; k < dx.length; k++) X[k] += dx[k]; left = findCrossings(X, m).length; }
      return { X, left };
    };
    expect(findCrossings(Float64Array.from(x), m).length).toBeGreaterThan(5);
    expect(run(contourStep).left).toBeGreaterThan(0);
    const { X, left } = run(regionStep);
    expect(left).toBe(0);
    // The strap moved back up through, not the sheet carried down round it.
    for (let i = 0; i < base; i++) expect(X[3 * i + 2]).toBe(0);
    for (let i = base; i < N; i++) expect(X[3 * i + 2]).toBeGreaterThan(-0.001);
  });

  // A strap's edge pushed into a sleeve's fold, through its crease, as the
  // settle left a handbag hung through an eased sleeve (points 0-14 the
  // sleeve, 15-22 the strap, micrometres round where they cross): a short
  // curve from the strap's edge round a crease point and back. Contours have
  // no inside, and neither cloth a region cut off, to move; the strap's edge
  // is drawn back out of the fold.
  it('draws a strap\'s edge back out of the fold it was pushed into', () => {
    const pts = [-1089, 24011, -32817, 16251, -11866, -19317, 16314, 15743, -35899, 12298, 14576, -24410, -4440, 13055, -20546, 411, 14791, 1270, -8825, 30346, -15118, -27761, 16224, -13801, 23464, -6201, 5058, -807, -7629, -2265, -32733, -9760, 17228, 22850, -11670, 7149, -16552, -17805, 36931, 695, 11273, 6181, 17918, 11236, 39171, -6823, -16322, -30348, -2445, -19714, -13835, 6248, -22888, 1328, 13000, -27124, 16698, 15206, -3369, 20417, 2902, 619, 8196, -4699, 4237, -8414, -13713, 7732, -26335];
    const tris = Int32Array.from([0, 2, 3, 0, 3, 4, 0, 4, 6, 7, 6, 4, 7, 4, 5, 5, 1, 8, 5, 8, 9, 10, 5, 9, 10, 9, 12, 9, 13, 12, 9, 8, 13, 14, 13, 11, 5, 4, 3, 5, 3, 1, 19, 18, 20, 18, 17, 20, 16, 15, 22, 20, 17, 21, 17, 16, 21, 21, 16, 22]);
    const n = pts.length / 3, m = untangleMesh(n, tris, []);
    const w = new Float64Array(n).fill(1), dx = new Float64Array(3 * n), count = new Float64Array(n);
    const run = (step: typeof contourStep) => {
      const X = Float64Array.from(pts, (v) => v * 1e-6);
      let left = findCrossings(X, m).length;
      for (let s = 0; s < 100 && left; s++) { step(X, w, m, findCrossings(X, m), 0.0005, dx, count); for (let k = 0; k < dx.length; k++) X[k] += dx[k]; left = findCrossings(X, m).length; }
      return { X, left };
    };
    expect(findCrossings(Float64Array.from(pts, (v) => v * 1e-6), m).length).toBeGreaterThan(2);
    expect(run(contourStep).left).toBeGreaterThan(0);
    expect(run(regionStep).left).toBeGreaterThan(0);
    const { X, left } = run(edgeStep);
    expect(left).toBe(0);
    // Drawn apart, not flung: nothing moved further than a centimetre.
    for (let i = 0; i < n; i++) expect(Math.hypot(X[3 * i] - pts[3 * i] * 1e-6, X[3 * i + 1] - pts[3 * i + 1] * 1e-6, X[3 * i + 2] - pts[3 * i + 2] * 1e-6)).toBeLessThan(0.01);
  });
});

// Shared by the detach tests: how far one piece's points lie off another's surface.

/** How far each point of `q` is off the surface of a piece's triangles (`tris` into `P`), the furthest. */
export function offSurface(qs: number[][], P: number[][], tris: number[]): number {
  let worst = 0;
  for (const q of qs) {
    let best = Infinity;
    for (let t = 0; t < tris.length; t += 3) {
      const A = P[tris[t]], B = P[tris[t + 1]], C = P[tris[t + 2]];
      const ab = [0, 1, 2].map((k) => B[k] - A[k]), ac = [0, 1, 2].map((k) => C[k] - A[k]), ap = [0, 1, 2].map((k) => q[k] - A[k]);
      const dot = (x: number[], y: number[]) => x[0] * y[0] + x[1] * y[1] + x[2] * y[2];
      const d1 = dot(ab, ap), d2 = dot(ac, ap), d3 = dot(ab, ab), d4 = dot(ab, ac), d5 = dot(ac, ac), den = d3 * d5 - d4 * d4;
      let v = den > 1e-14 ? (d5 * d1 - d4 * d2) / den : 0, w = den > 1e-14 ? (d3 * d2 - d4 * d1) / den : 0;
      v = Math.max(0, Math.min(1, v)); w = Math.max(0, Math.min(1 - v, w));
      best = Math.min(best, Math.hypot(A[0] + ab[0] * v + ac[0] * w - q[0], A[1] + ab[1] * v + ac[1] * w - q[1], A[2] + ab[2] * v + ac[2] * w - q[2]));
    }
    worst = Math.max(worst, best);
  }
  return worst;
}

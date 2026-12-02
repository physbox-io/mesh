/**
 * A garment's pattern piece laid out round the limb it is worn over, as
 * pattern CAD arranges a sleeve or a trouser leg before it is sewn: its grain
 * along the limb's line as posed (bent at the elbow or knee as the form is),
 * its width wrapped round the line clear of the limb, its seam edges either
 * side of where the seam lies worn, so sewing closes it without a twist.
 * Laid flat beside a bent arm instead, a sleeve closed into a tube twisted
 * round it (its underarm seam 13 cm off its line at the elbow), and the
 * seam stayed open across the crook.
 *
 * Pure: the piece's flat points, where each is worn (null for a point of its
 * own), and the limb's line in, each point's place and outward direction out,
 * in the garment's frame.
 */

import type { LimbPath } from './limbPath';

/** How far clear of the cloth as worn a piece is laid round its limb, metres. */
export const CURL_CLEAR = 0.03;
/** The least of its round a piece leaves open, so its seam edges start apart. */
const CURL_GAP = 0.15;

const cross = (a: number[], b: number[]) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a: number[], b: number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const unit = (a: number[]) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };

export interface CurledPiece { at: number[][]; out: number[][] }

/**
 * `uv` the piece's flat points (u across, v along its grain), `tris` its
 * triangles (wound to face out as worn), `worn` where
 * each is worn, `path` the limb's line. Null when too little of it is worn
 * to place it by.
 */
export function curlRound(uv: [number, number][], tris: number[], worn: (number[] | null)[], path: LimbPath, clear = CURL_CLEAR): CurledPiece | null {
  const idx = worn.map((w, i) => (w ? i : -1)).filter((i) => i >= 0);
  if (idx.length < 3) return null;
  // Each worn point's distance along the line and offset from it.
  const sOf: number[] = new Array(uv.length).fill(NaN), rOf: number[] = new Array(uv.length).fill(NaN);
  for (const i of idx) {
    const c = path.closest(worn[i]!);
    sOf[i] = c.s;
    rOf[i] = Math.hypot(worn[i]![0] - c.p[0], worn[i]![1] - c.p[1], worn[i]![2] - c.p[2]);
  }
  // The grain along the line: v against s, either way, for a point of its own.
  let mv = 0, ms = 0;
  for (const i of idx) { mv += uv[i][1]; ms += sOf[i]; }
  mv /= idx.length; ms /= idx.length;
  let cov = 0;
  for (const i of idx) cov += (uv[i][1] - mv) * (sOf[i] - ms);
  const sv = cov < 0 ? -1 : 1;
  let rMean = 0, uMin = Infinity, uMax = -Infinity;
  for (const i of idx) rMean += rOf[i] / idx.length;
  for (const [u] of uv) { uMin = Math.min(uMin, u); uMax = Math.max(uMax, u); }
  const R = rMean + clear, width = Math.max(1e-6, uMax - uMin);
  // Round at its width on its radius, or tighter so its edges stay apart.
  const k = Math.min(1 / R, ((1 - CURL_GAP) * 2 * Math.PI) / width);
  // Round the line turned wide enough at its joints that the inside of a bend does not fold through itself.
  const line = path.refillet(R + clear);
  // A frame along the line, carried from its root.
  const t0 = line.tangent(0), ref = Math.abs(t0[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
  const e10 = unit(cross(cross(t0, ref), t0));
  const frame = (s: number) => {
    const t = line.tangent(s), e1 = unit(line.carry(e10, 0, s));
    return { t, e1, e2: cross(t, e1) };
  };
  // Where round the line each worn point is.
  const phi: number[] = new Array(uv.length).fill(NaN);
  for (const i of idx) {
    const f = frame(sOf[i]), p = line.at(sOf[i]), d = [worn[i]![0] - p[0], worn[i]![1] - p[1], worn[i]![2] - p[2]];
    phi[i] = Math.atan2(dot(d, f.e2), dot(d, f.e1));
  }
  // Round the way and from where its points best fall on theirs: the seam edges, apart, either side of the seam's line.
  let best = { dir: 1, phi0: 0, fit: -1 };
  for (const dir of [1, -1]) {
    let cx = 0, cy = 0;
    for (const i of idx) { const a = phi[i] - dir * k * uv[i][0]; cx += Math.cos(a); cy += Math.sin(a); }
    const fit = Math.hypot(cx, cy) / idx.length;
    if (fit > best.fit) best = { dir, phi0: Math.atan2(cy, cx), fit };
  }
  const lay = (dir: number, phi0: number) => {
    const at: number[][] = [], out: number[][] = [];
    uv.forEach(([u, v], i) => {
      const s = Number.isFinite(sOf[i]) ? sOf[i] : ms + sv * (v - mv);
      const r = (Number.isFinite(rOf[i]) ? rOf[i] : rMean) + clear;
      const a = phi0 + dir * k * u, f = frame(s), p = line.at(s);
      const o = [Math.cos(a) * f.e1[0] + Math.sin(a) * f.e2[0], Math.cos(a) * f.e1[1] + Math.sin(a) * f.e2[1], Math.cos(a) * f.e1[2] + Math.sin(a) * f.e2[2]];
      at.push([p[0] + r * o[0], p[1] + r * o[1], p[2] + r * o[2]]);
      out.push(o);
    });
    return { at, out };
  };
  // Facing out, as it is worn: wound the other way round, it would be sewn up inside out.
  const laid = lay(best.dir, best.phi0);
  let facing = 0;
  for (let q = 0; q < tris.length; q += 3) {
    const [A, B, C] = [tris[q], tris[q + 1], tris[q + 2]].map((i) => laid.at[i]);
    const n = cross([B[0] - A[0], B[1] - A[1], B[2] - A[2]], [C[0] - A[0], C[1] - A[1], C[2] - A[2]]);
    facing += dot(n, laid.out[tris[q]]);
  }
  if (facing >= 0) return laid;
  let cx = 0, cy = 0;
  for (const i of idx) { const a = phi[i] + best.dir * k * uv[i][0]; cx += Math.cos(a); cy += Math.sin(a); }
  return lay(-best.dir, Math.atan2(cy, cx));
}

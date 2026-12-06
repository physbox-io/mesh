/**
 * Live 60 fps two-phase garment sculpting session math:
 * - Deforms live cloth vertices on the main thread (inflate, deflate, grab, smooth, erase)
 * - Replays stroke history cleanly for instant per-stroke undo/redo
 * - Back-projects displaced draped vertices to un-draped shell positions (`flex.restPos`)
 *   to eliminate draped-vs-shell spatial drift when consolidating into `draft.sculpt` dabs
 * - Estimates dome Gaussian curvature (matching `sculptDarts` 0.14 rad threshold) for UI preview
 */
import * as THREE from 'three';
import type { GarmentSculpt } from '../../types/cloth';
import type { FlexInfo } from '../../workers/physicsWorkerProtocol';
import { mergeSculptDabs } from './garmentSculpt';
import { angleDeficits } from './sculptDarts';

export type SculptBrushMode = 'inflate' | 'deflate' | 'grab' | 'smooth' | 'erase';

export interface SculptBrushDab {
  /** World-space (Z-up) brush center on the cloth surface. */
  center: [number, number, number];
  /** Outward surface normal at the brush center (Z-up). */
  normal: [number, number, number];
  /** World-space drag delta for the `grab` brush (Z-up). */
  delta?: [number, number, number];
  /** Brush radius in metres. */
  radius: number;
  /** Per-dab displacement amount in metres. */
  amount: number;
}

export interface SculptSessionStroke {
  id: number;
  mode: SculptBrushMode;
  mirror: boolean;
  /** Per-vertex incremental deltas `[dx, dy, dz]` applied by this stroke, keyed by global flexvert index. */
  deltas: Map<number, [number, number, number]>;
}

/** Smooth C1 radial falloff `(1 - q)^2` matching `garmentSculpt.ts`. */
export function brushFalloff(distSq: number, radiusSq: number): number {
  if (distSq >= radiusSq || radiusSq <= 1e-12) return 0;
  const q = distSq / radiusSq;
  const t = 1 - q;
  return t * t;
}

/**
 * Mirrors a world-space point or vector across the garment's local `x = 0` symmetry plane
 * using the garment's world matrix (`garmentToWorld` and its inverse `worldToGarment`).
 */
export function mirrorWorldPoint(
  p: [number, number, number],
  worldToGarment: THREE.Matrix4,
  garmentToWorld: THREE.Matrix4,
): [number, number, number] {
  const v = new THREE.Vector3(p[0], p[1], p[2]).applyMatrix4(worldToGarment);
  v.x = -v.x;
  v.applyMatrix4(garmentToWorld);
  return [v.x, v.y, v.z];
}

export function mirrorWorldVector(
  d: [number, number, number],
  worldToGarment: THREE.Matrix4,
  garmentToWorld: THREE.Matrix4,
): [number, number, number] {
  const v = new THREE.Vector3(d[0], d[1], d[2]).transformDirection(worldToGarment);
  v.x = -v.x;
  v.transformDirection(garmentToWorld);
  const len = Math.hypot(d[0], d[1], d[2]);
  return [v.x * len, v.y * len, v.z * len];
}

/**
 * Applies a single brush dab onto `offsets` (mutating both `offsets` and `stroke.deltas`)
 * across all `flexes` belonging to the garment, using `basePos` (`flexvert_xpos`).
 */
export function applyBrushDab(
  mode: SculptBrushMode,
  dab: SculptBrushDab,
  mirror: boolean,
  flexes: readonly FlexInfo[],
  basePos: ArrayLike<number>,
  offsets: Map<number, [number, number, number]>,
  stroke: SculptSessionStroke,
  worldToGarment?: THREE.Matrix4 | null,
  garmentToWorld?: THREE.Matrix4 | null,
): boolean {
  const r2 = dab.radius * dab.radius;
  if (r2 <= 1e-12) return false;

  const centers: { center: [number, number, number]; normal: [number, number, number]; delta?: [number, number, number] }[] = [
    { center: dab.center, normal: dab.normal, delta: dab.delta },
  ];
  if (mirror && worldToGarment && garmentToWorld) {
    const mc = mirrorWorldPoint(dab.center, worldToGarment, garmentToWorld);
    const mn = mirrorWorldVector(dab.normal, worldToGarment, garmentToWorld);
    const md = dab.delta ? mirrorWorldVector(dab.delta, worldToGarment, garmentToWorld) : undefined;
    // Avoid double-applying right on the symmetry plane
    const sep = Math.hypot(mc[0] - dab.center[0], mc[1] - dab.center[1], mc[2] - dab.center[2]);
    if (sep > dab.radius * 0.15) {
      centers.push({ center: mc, normal: mn, delta: md });
    }
  }

  let changed = false;

  // For smooth brush, precompute current neighbor average offsets inside affected radius.
  let smoothAvg: Map<number, [number, number, number]> | null = null;
  if (mode === 'smooth') {
    smoothAvg = new Map<number, [number, number, number]>();
    const counts = new Map<number, number>();
    for (const flex of flexes) {
      const elems = flex.elems;
      const adr = flex.vertadr;
      for (let t = 0; t < elems.length; t += 3) {
        const tri = [adr + elems[t], adr + elems[t + 1], adr + elems[t + 2]];
        for (let k = 0; k < 3; k++) {
          const a = tri[k], b = tri[(k + 1) % 3], c = tri[(k + 2) % 3];
          const ob = offsets.get(b), oc = offsets.get(c);
          let acc = smoothAvg.get(a);
          if (!acc) { acc = [0, 0, 0]; smoothAvg.set(a, acc); }
          if (ob) { acc[0] += ob[0]; acc[1] += ob[1]; acc[2] += ob[2]; }
          if (oc) { acc[0] += oc[0]; acc[1] += oc[1]; acc[2] += oc[2]; }
          counts.set(a, (counts.get(a) ?? 0) + 2);
        }
      }
    }
    for (const [gi, acc] of smoothAvg) {
      const cnt = counts.get(gi) ?? 1;
      acc[0] /= cnt; acc[1] /= cnt; acc[2] /= cnt;
    }
  }

  for (const flex of flexes) {
    const N = flex.vertnum;
    const adr = flex.vertadr;
    if (basePos.length < 3 * (adr + N)) continue;
    for (let i = 0; i < N; i++) {
      const gi = adr + i;
      const k3 = 3 * gi;
      const cur = offsets.get(gi);
      const px = basePos[k3] + (cur ? cur[0] : 0);
      const py = basePos[k3 + 1] + (cur ? cur[1] : 0);
      const pz = basePos[k3 + 2] + (cur ? cur[2] : 0);

      // Evaluate nearest center (so mirrored strokes don't double-stack on the midline)
      let bestW = 0;
      let bestC = centers[0];
      for (const c of centers) {
        const dx = px - c.center[0], dy = py - c.center[1], dz = pz - c.center[2];
        const w = brushFalloff(dx * dx + dy * dy + dz * dz, r2);
        if (w > bestW) { bestW = w; bestC = c; }
      }
      if (bestW <= 1e-6) continue;

      let ddx = 0, ddy = 0, ddz = 0;
      if (mode === 'inflate' || mode === 'deflate') {
        const sign = mode === 'inflate' ? 1 : -1;
        const step = sign * dab.amount * bestW;
        ddx = bestC.normal[0] * step;
        ddy = bestC.normal[1] * step;
        ddz = bestC.normal[2] * step;
      } else if (mode === 'grab' && bestC.delta) {
        ddx = bestC.delta[0] * bestW;
        ddy = bestC.delta[1] * bestW;
        ddz = bestC.delta[2] * bestW;
      } else if (mode === 'smooth' && smoothAvg) {
        const avg = smoothAvg.get(gi);
        if (avg) {
          const ox = cur ? cur[0] : 0, oy = cur ? cur[1] : 0, oz = cur ? cur[2] : 0;
          const alpha = Math.min(0.65, bestW * 0.45);
          ddx = (avg[0] - ox) * alpha;
          ddy = (avg[1] - oy) * alpha;
          ddz = (avg[2] - oz) * alpha;
        }
      } else if (mode === 'erase') {
        if (!cur) continue;
        const alpha = Math.min(1, bestW * 0.5);
        ddx = -cur[0] * alpha;
        ddy = -cur[1] * alpha;
        ddz = -cur[2] * alpha;
      }

      if (Math.abs(ddx) + Math.abs(ddy) + Math.abs(ddz) < 1e-7) continue;

      const nx = (cur ? cur[0] : 0) + ddx;
      const ny = (cur ? cur[1] : 0) + ddy;
      const nz = (cur ? cur[2] : 0) + ddz;
      if (Math.hypot(nx, ny, nz) < 1e-5) {
        offsets.delete(gi);
      } else {
        offsets.set(gi, [nx, ny, nz]);
      }

      const prevS = stroke.deltas.get(gi);
      if (prevS) {
        prevS[0] += ddx; prevS[1] += ddy; prevS[2] += ddz;
      } else {
        stroke.deltas.set(gi, [ddx, ddy, ddz]);
      }
      changed = true;
    }
  }
  return changed;
}

/** Recomputes the net per-vertex offset map by replaying `strokes` (for instant undo/redo). */
export function recomputeOffsets(strokes: readonly SculptSessionStroke[]): Map<number, [number, number, number]> {
  const out = new Map<number, [number, number, number]>();
  for (const s of strokes) {
    for (const [gi, d] of s.deltas) {
      const cur = out.get(gi);
      if (cur) {
        cur[0] += d[0]; cur[1] += d[1]; cur[2] += d[2];
      } else {
        out.set(gi, [d[0], d[1], d[2]]);
      }
    }
  }
  for (const [gi, v] of out) {
    if (Math.hypot(v[0], v[1], v[2]) < 1e-5) out.delete(gi);
  }
  return out;
}

/**
 * Computes area-weighted outward vertex normals for a flex using `pos` (3 * N floats).
 */
function flexNormals(pos: ArrayLike<number>, offset: number, vertnum: number, elems: readonly number[]): Float32Array {
  const n = new Float32Array(3 * vertnum);
  for (let t = 0; t < elems.length; t += 3) {
    const ia = elems[t], ib = elems[t + 1], ic = elems[t + 2];
    const a = offset + 3 * ia, b = offset + 3 * ib, c = offset + 3 * ic;
    const ux = pos[b] - pos[a], uy = pos[b + 1] - pos[a + 1], uz = pos[b + 2] - pos[a + 2];
    const vx = pos[c] - pos[a], vy = pos[c + 1] - pos[a + 1], vz = pos[c + 2] - pos[a + 2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    n[3 * ia] += nx; n[3 * ia + 1] += ny; n[3 * ia + 2] += nz;
    n[3 * ib] += nx; n[3 * ib + 1] += ny; n[3 * ib + 2] += nz;
    n[3 * ic] += nx; n[3 * ic + 1] += ny; n[3 * ic + 2] += nz;
  }
  for (let i = 0; i < vertnum; i++) {
    const k = 3 * i;
    const l = Math.hypot(n[k], n[k + 1], n[k + 2]);
    if (l > 1e-12) { n[k] /= l; n[k + 1] /= l; n[k + 2] /= l; }
  }
  return n;
}

/**
 * Consolidates the session's net 3D vertex offsets into clean `GarmentSculpt` dabs
 * by back-projecting each displaced `flexvert` to its un-draped `flex.restPos`
 * (eliminating draped-vs-shell drift on skirts, hems, and sleeves), then clustering
 * nearby displaced vertices into compact dabs.
 */
export function consolidateSessionToDabs(
  existing: readonly GarmentSculpt[],
  offsets: ReadonlyMap<number, [number, number, number]>,
  flexes: readonly FlexInfo[],
  basePos: ArrayLike<number>,
  worldToGarment: THREE.Matrix4,
  dabRadius: number,
  mirror: boolean,
): GarmentSculpt[] {
  if (!offsets.size) return existing.slice();
  const round = (v: number) => Math.round(v * 1e4) / 1e4;
  const samples: { at: [number, number, number]; amount: number }[] = [];
  const tmp = new THREE.Vector3();

  for (const flex of flexes) {
    const N = flex.vertnum;
    const adr = flex.vertadr;
    if (basePos.length < 3 * (adr + N)) continue;
    const normals = flexNormals(basePos, 3 * adr, N, flex.elems);
    const rest = flex.restPos && flex.restPos.length === 3 * N ? flex.restPos : null;

    for (let i = 0; i < N; i++) {
      const gi = adr + i;
      const off = offsets.get(gi);
      if (!off) continue;
      // Signed displacement along the draped surface normal
      const nx = normals[3 * i], ny = normals[3 * i + 1], nz = normals[3 * i + 2];
      const signed = off[0] * nx + off[1] * ny + off[2] * nz;
      if (Math.abs(signed) < 0.001) continue;

      // Back-project to un-draped shell coordinates when available
      if (rest) {
        tmp.set(rest[3 * i], rest[3 * i + 1], rest[3 * i + 2]);
      } else {
        tmp.set(basePos[3 * gi], basePos[3 * gi + 1], basePos[3 * gi + 2]);
      }
      tmp.applyMatrix4(worldToGarment);
      // If mirroring is enabled, fold -x onto +x so we don't emit duplicate mirrored dabs
      if (mirror && tmp.x < -0.005) continue;
      samples.push({ at: [tmp.x, tmp.y, tmp.z], amount: signed });
    }
  }

  if (!samples.length) return existing.slice();

  // Greedy peak-first spatial clustering so a broad sculpted dome becomes a small set of clean dabs
  samples.sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount));
  const clusterR = Math.max(0.025, dabRadius * 0.55);
  const clusterR2 = clusterR * clusterR;
  const added: GarmentSculpt[] = [];
  const taken = new Uint8Array(samples.length);

  for (let i = 0; i < samples.length; i++) {
    if (taken[i]) continue;
    const seed = samples[i];
    let sx = 0, sy = 0, sz = 0, wSum = 0;
    for (let j = i; j < samples.length; j++) {
      if (taken[j]) continue;
      const s = samples[j];
      if (Math.sign(s.amount) !== Math.sign(seed.amount)) continue;
      const dx = s.at[0] - seed.at[0], dy = s.at[1] - seed.at[1], dz = s.at[2] - seed.at[2];
      if (dx * dx + dy * dy + dz * dz <= clusterR2) {
        taken[j] = 1;
        const w = Math.abs(s.amount);
        sx += s.at[0] * w; sy += s.at[1] * w; sz += s.at[2] * w;
        wSum += w;
      }
    }
    if (wSum <= 1e-6) continue;
    added.push({
      at: [round(sx / wSum), round(sy / wSum), round(sz / wSum)],
      radius: round(dabRadius),
      amount: round(seed.amount),
      ...(mirror ? {} : { mirror: false }),
    });
  }

  return mergeSculptDabs(existing, added);
}

/** Threshold matching `sculptDarts.ts` (`MIN_CURVE = 0.14` rad). */
export const SCULPT_AUTO_DART_THRESHOLD = 0.14;

/**
 * Estimates peak Gaussian angle-deficit curvature (radians) introduced by the
 * current live sculpt session offsets, so the UI can warn when auto-darts will trigger.
 */
export function estimateSessionPeakCurvature(
  flexes: readonly FlexInfo[],
  basePos: ArrayLike<number>,
  offsets: ReadonlyMap<number, [number, number, number]>,
  reach: number,
): { peakRad: number; willAutoDart: boolean } {
  if (!offsets.size || reach <= 0) return { peakRad: 0, willAutoDart: false };
  let peakRad = 0;
  const r2 = reach * reach;
  for (const flex of flexes) {
    const N = flex.vertnum;
    const adr = flex.vertadr;
    if (N < 4 || basePos.length < 3 * (adr + N)) continue;
    let hasOffset = false;
    for (let i = 0; i < N; i++) {
      if (offsets.has(adr + i)) { hasOffset = true; break; }
    }
    if (!hasOffset) continue;
    const pts: number[][] = new Array(N);
    for (let i = 0; i < N; i++) {
      const gi = adr + i, k3 = 3 * gi;
      const o = offsets.get(gi);
      pts[i] = [basePos[k3] + (o ? o[0] : 0), basePos[k3 + 1] + (o ? o[1] : 0), basePos[k3 + 2] + (o ? o[2] : 0)];
    }
    const { deficit } = angleDeficits(pts, flex.elems);
    const active: number[] = [];
    for (let i = 0; i < N; i++) if (offsets.has(adr + i) && deficit[i] !== 0) active.push(i);
    for (const i of active) {
      const p = pts[i];
      let acc = 0;
      for (const j of active) {
        const q = pts[j];
        if ((p[0] - q[0]) ** 2 + (p[1] - q[1]) ** 2 + (p[2] - q[2]) ** 2 < r2) acc += deficit[j];
      }
      if (acc > peakRad) peakRad = acc;
    }
  }
  return { peakRad, willAutoDart: peakRad >= SCULPT_AUTO_DART_THRESHOLD };
}

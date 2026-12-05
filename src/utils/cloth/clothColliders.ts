/**
 * What cloth lies on: every drawn geom of every body that is not itself
 * cloth (a collision-only proxy is left out, so cloth lies on the surface you
 * see). Primitives are exact distance functions in their own frame; a mesh is
 * a signed-distance grid built once in its body's frame, so cloth collides
 * with its real, concave shape. Each collider is posed every step from its
 * body, so a moving body pushes cloth.
 *
 * Z-up metres throughout, mesh vertices converted from the scene graph's
 * Three.js Y-up as they are read.
 */

import * as THREE from 'three';
import type { SceneGeom, SceneNode } from '../../types/scene';
import { resolveCsgGeoms } from '../csg';
import { bodyLocalMatrix } from '../bodyWorld';
import { generateWedgeMeshData } from '../geom';
import { primitiveInto, SdfGrid, type ColliderShape, type Contact, type ContactOut } from './clothShapes';
import { clothMemoised } from './clothMemo';

export { SdfGrid, type ColliderShape, type Contact, type ContactOut } from './clothShapes';

export interface Collider {
  /** Optional geom name (e.g. `form_armL`) for identifying articulated-rig targets. */
  name?: string;
  /** True for temporary kinematic-bend colliders managed solely by `setColliderPose` (skipped by `setPoses`). */
  kinematicOnly?: boolean;
  /** The MuJoCo body it moves with; null for the world (the floor). */
  body: string | null;
  /**
   * Or the MuJoCo geom it is, posed by the geom itself (a mesh read from
   * MuJoCo's own copy, which is in the geom's frame).
   */
  geom?: number;
  /** Geom frame in its body's frame. */
  local: THREE.Matrix4;
  shape: ColliderShape;
  friction: number;
  /** Bounds in the geom frame: its world box (the broad phase) and how far a pose change can move it. */
  bounds: { min: number[]; max: number[] };
}

const gridCache = new Map<string, SdfGrid>();

/** Closest point on triangle abc to p (Ericson), written into `out`; no allocation, as it runs a million times per grid. */
export function closestOnTri(px: number, py: number, pz: number, a: number[], b: number[], c: number[], out: number[]): void {
  const abx = b[0] - a[0], aby = b[1] - a[1], abz = b[2] - a[2], acx = c[0] - a[0], acy = c[1] - a[1], acz = c[2] - a[2];
  const apx = px - a[0], apy = py - a[1], apz = pz - a[2];
  const d1 = abx * apx + aby * apy + abz * apz, d2 = acx * apx + acy * apy + acz * apz;
  if (d1 <= 0 && d2 <= 0) { out[0] = a[0]; out[1] = a[1]; out[2] = a[2]; return; }
  const bpx = px - b[0], bpy = py - b[1], bpz = pz - b[2];
  const d3 = abx * bpx + aby * bpy + abz * bpz, d4 = acx * bpx + acy * bpy + acz * bpz;
  if (d3 >= 0 && d4 <= d3) { out[0] = b[0]; out[1] = b[1]; out[2] = b[2]; return; }
  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) { const v = d1 / (d1 - d3); out[0] = a[0] + v * abx; out[1] = a[1] + v * aby; out[2] = a[2] + v * abz; return; }
  const cpx = px - c[0], cpy = py - c[1], cpz = pz - c[2];
  const d5 = abx * cpx + aby * cpy + abz * cpz, d6 = acx * cpx + acy * cpy + acz * cpz;
  if (d6 >= 0 && d5 <= d6) { out[0] = c[0]; out[1] = c[1]; out[2] = c[2]; return; }
  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) { const w = d2 / (d2 - d6); out[0] = a[0] + w * acx; out[1] = a[1] + w * acy; out[2] = a[2] + w * acz; return; }
  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const w = (d4 - d3) / (d4 - d3 + (d5 - d6));
    out[0] = b[0] + w * (c[0] - b[0]); out[1] = b[1] + w * (c[1] - b[1]); out[2] = b[2] + w * (c[2] - b[2]); return;
  }
  const den = 1 / (va + vb + vc), v = vb * den, w = vc * den;
  out[0] = a[0] + abx * v + acx * w; out[1] = a[1] + aby * v + acy * w; out[2] = a[2] + abz * v + acz * w;
}

/**
 * A signed-distance grid for a closed mesh (Z-up points, outward triangles),
 * exact within a band of the surface and filled beyond it: outside by flood
 * from the grid's edge, inside as minus the band.
 */
export function buildSdf(points: number[][], tris: ArrayLike<number>): SdfGrid {
  // Pure, so kept by the memo when one is set (clothMemo); a kept copy is plain data, made a grid again.
  return clothMemoised('buildSdf', [points, tris], () => sdfOf(points, tris), (g) => {
    const s = g as SdfGrid;
    return new SdfGrid(s.min, s.cell, s.dims, s.d);
  });
}

function sdfOf(points: number[][], tris: ArrayLike<number>): SdfGrid {
  let min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (const p of points) for (let a = 0; a < 3; a++) { min[a] = Math.min(min[a], p[a]); max[a] = Math.max(max[a], p[a]); }
  const extent = Math.max(max[0] - min[0], max[1] - min[1], max[2] - min[2]);
  // Fine enough for the thinnest part of a limb: at a ninetieth of a leg's
  // length (1 cm) a foot was three cells thick, and a sock 6 mm off it read
  // as a centimetre inside.
  const cell = Math.min(0.02, Math.max(0.004, extent / 180));
  const BAND = 2;
  const pad = cell * (BAND + 2);
  min = min.map((v) => v - pad); max = max.map((v) => v + pad);
  const dims = [0, 1, 2].map((a) => Math.ceil((max[a] - min[a]) / cell) + 1) as [number, number, number];
  const [nx, ny, nz] = dims;
  const N = nx * ny * nz, nyNx = nx * ny, invCell = 1 / cell;
  const min0 = min[0], min1 = min[1], min2 = min[2];
  const d = new Float32Array(N).fill(Infinity);
  const near = new Uint8Array(N);
  const align = new Float32Array(N);
  const bandDist = BAND * cell;
  const bandCheck = bandDist + 1e-5;
  const bandCheck2 = bandCheck * bandCheck;
  for (let t = 0; t < tris.length; t += 3) {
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
    const planeBound = bandCheck * nl;
    const absN0 = n0 < 0 ? -n0 : n0;
    const invN0 = absN0 > 1e-15 ? 1 / n0 : 0;
    const slabHalfX = absN0 > 1e-15 ? planeBound / absN0 : Infinity;
    let minX = ax0 < bx0 ? ax0 : bx0; if (cx0 < minX) minX = cx0;
    let maxX = ax0 > bx0 ? ax0 : bx0; if (cx0 > maxX) maxX = cx0;
    let minY = ay0 < by0 ? ay0 : by0; if (cy0 < minY) minY = cy0;
    let maxY = ay0 > by0 ? ay0 : by0; if (cy0 > maxY) maxY = cy0;
    let minZ = az0 < bz0 ? az0 : bz0; if (cz0 < minZ) minZ = cz0;
    let maxZ = az0 > bz0 ? az0 : bz0; if (cz0 > maxZ) maxZ = cz0;
    const lo0 = Math.max(0, Math.floor((minX - min0) * invCell) - BAND);
    const hi0 = Math.min(nx - 1, Math.ceil((maxX - min0) * invCell) + BAND);
    const lo1 = Math.max(0, Math.floor((minY - min1) * invCell) - BAND);
    const hi1 = Math.min(ny - 1, Math.ceil((maxY - min1) * invCell) + BAND);
    const lo2 = Math.max(0, Math.floor((minZ - min2) * invCell) - BAND);
    const hi2 = Math.min(nz - 1, Math.ceil((maxZ - min2) * invCell) + BAND);
    const ox = (ax0 + bx0 + cx0) / 3, oy = (ay0 + by0 + cy0) / 3, oz = (az0 + bz0 + cz0) / 3;
    const dax = ax0 - ox, day = ay0 - oy, daz = az0 - oz;
    const dbx = bx0 - ox, dby = by0 - oy, dbz = bz0 - oz;
    const dcx = cx0 - ox, dcy = cy0 - oy, dcz = cz0 - oz;
    const rad = Math.sqrt(Math.max(dax * dax + day * day + daz * daz, dbx * dbx + dby * dby + dbz * dbz, dcx * dcx + dcy * dcy + dcz * dcz));
    const reach2 = (bandCheck + rad) * (bandCheck + rad) * (1 + 1e-9) + 1e-18;
    for (let k = lo2; k <= hi2; k++) {
      const pz = min2 + k * cell, kOff = k * nyNx, apz = pz - az0, dzA = apz * n2, rz2 = (pz - oz) * (pz - oz);
      if (rz2 > reach2) continue;
      const bpz = pz - bz0, cpz = pz - cz0;
      for (let j = lo1; j <= hi1; j++) {
        const py = min1 + j * cell, jkOff = kOff + j * nx, apy = py - ay0, dyzA = apy * n1 + dzA;
        const left = reach2 - rz2 - (py - oy) * (py - oy);
        if (left < 0) continue;
        const half = Math.sqrt(left);
        let i0 = Math.max(lo0, Math.floor((ox - half - min0) * invCell));
        let i1 = Math.min(hi0, Math.ceil((ox + half - min0) * invCell));
        if (invN0 !== 0) {
          const xMid = ax0 - dyzA * invN0;
          const s0 = Math.floor((xMid - slabHalfX - min0) * invCell);
          const s1 = Math.ceil((xMid + slabHalfX - min0) * invCell);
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
          const px = min0 + i * cell;
          const apx = px - ax0;
          const pDist = apx * n0 + dyzA;
          if (pDist > planeBound || pDist < -planeBound) continue;
          const idx = jkOff + i;
          const curSigned = d[idx];
          const cur = curSigned < 0 ? -curSigned : curSigned;
          let maxD2 = bandCheck2;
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
          // Inside or out by the nearest face; where two are as near (the
          // nearest point on the edge or corner they share), by the one facing
          // the point most squarely. By the first of them found instead, a point
          // beside the edge of a flat lid read as inside it, from the lid's side.
          const facing = (side < 0 ? -side : side) / (nl * (dist > 1e-12 ? dist : 1e-12));
          const tie = Math.abs(dist - cur) <= 1e-6 + 1e-4 * dist;
          if ((dist < cur && !tie) || (tie && facing > align[idx])) {
            d[idx] = side < 0 ? -dist : dist;
            align[idx] = facing;
            near[idx] = 1;
          }
        }
      }
    }
  }
  // Only within the band is every triangle near enough sure to have been
  // tried; a cell further off may have met only far ones and taken its
  // distance and side from them (one beside a torso's hip read 3 cm inside
  // it). Those go to the fill below.
  for (let idx = 0; idx < N; idx++) if (near[idx] && Math.abs(d[idx]) > bandDist) { near[idx] = 0; d[idx] = Infinity; }
  // Which side: by flood from the grid's edge, through every cell further
  // than half a cell from the surface (the cells within half a cell of it
  // close it off, so the flood cannot cross), reached means outside. Those
  // nearest cells keep the side their nearest face gave them. By that face
  // alone, a cell a centimetre off a foot's toe read inside it, and a sock
  // started there.
  const SKIN = 0.6 * cell;
  const outside = new Uint8Array(N);
  // Reuse one flat Int32Array buffer for both the outside flood stack and the inward BFS queue.
  const workQueue = new Int32Array(N);
  let sp = 0;
  for (let k = 0; k < nz; k++) {
    const kEdge = k === 0 || k === nz - 1, kOff = k * nyNx;
    for (let j = 0; j < ny; j++) {
      const jkEdge = kEdge || j === 0 || j === ny - 1, jkOff = kOff + j * nx;
      if (jkEdge) {
        for (let i = 0; i < nx; i++) {
          const idx = jkOff + i;
          if (!outside[idx] && !(near[idx] && Math.abs(d[idx]) < SKIN)) { outside[idx] = 1; workQueue[sp++] = idx; }
        }
      } else {
        const i0 = jkOff;
        if (!outside[i0] && !(near[i0] && Math.abs(d[i0]) < SKIN)) { outside[i0] = 1; workQueue[sp++] = i0; }
        const i1 = jkOff + nx - 1;
        if (!outside[i1] && !(near[i1] && Math.abs(d[i1]) < SKIN)) { outside[i1] = 1; workQueue[sp++] = i1; }
      }
    }
  }
  while (sp > 0) {
    const idx = workQueue[--sp];
    const k = (idx / nyNx) | 0;
    const rem = idx - k * nyNx;
    const j = (rem / nx) | 0;
    const i = rem - j * nx;
    const fromNear = near[idx], fromD = d[idx];
    if (i > 0) { const ni = idx - 1; if (!outside[ni] && (!near[ni] || (Math.abs(d[ni]) >= SKIN && (!fromNear || fromD * d[ni] > 0)))) { outside[ni] = 1; workQueue[sp++] = ni; } }
    if (i < nx - 1) { const ni = idx + 1; if (!outside[ni] && (!near[ni] || (Math.abs(d[ni]) >= SKIN && (!fromNear || fromD * d[ni] > 0)))) { outside[ni] = 1; workQueue[sp++] = ni; } }
    if (j > 0) { const ni = idx - nx; if (!outside[ni] && (!near[ni] || (Math.abs(d[ni]) >= SKIN && (!fromNear || fromD * d[ni] > 0)))) { outside[ni] = 1; workQueue[sp++] = ni; } }
    if (j < ny - 1) { const ni = idx + nx; if (!outside[ni] && (!near[ni] || (Math.abs(d[ni]) >= SKIN && (!fromNear || fromD * d[ni] > 0)))) { outside[ni] = 1; workQueue[sp++] = ni; } }
    if (k > 0) { const ni = idx - nyNx; if (!outside[ni] && (!near[ni] || (Math.abs(d[ni]) >= SKIN && (!fromNear || fromD * d[ni] > 0)))) { outside[ni] = 1; workQueue[sp++] = ni; } }
    if (k < nz - 1) { const ni = idx + nyNx; if (!outside[ni] && (!near[ni] || (Math.abs(d[ni]) >= SKIN && (!fromNear || fromD * d[ni] > 0)))) { outside[ni] = 1; workQueue[sp++] = ni; } }
  }
  const far = cell * (BAND + 1);
  const inVisited = new Uint8Array(N);
  let inHead = 0, inTail = 0;
  for (let idx = 0; idx < N; idx++) {
    if (!near[idx]) {
      d[idx] = outside[idx] ? far : -far;
    } else {
      if (Math.abs(d[idx]) >= SKIN) d[idx] = outside[idx] ? Math.abs(d[idx]) : -Math.abs(d[idx]);
      if (d[idx] <= 0) {
        inVisited[idx] = 1;
        workQueue[inTail++] = idx;
      }
    }
  }
  // Propagate signed distance inward (-cell per step) from the narrow band so
  // deep interior cells (> 2 cells inside) still carry an outward gradient.
  while (inHead < inTail) {
    const idx = workQueue[inHead++], base = d[idx] - cell;
    const k = (idx / nyNx) | 0;
    const rem = idx - k * nyNx;
    const j = (rem / nx) | 0;
    const i = rem - j * nx;
    if (i > 0) { const nIdx = idx - 1; if (!outside[nIdx] && !near[nIdx] && !inVisited[nIdx]) { inVisited[nIdx] = 1; d[nIdx] = base; workQueue[inTail++] = nIdx; } }
    if (i < nx - 1) { const nIdx = idx + 1; if (!outside[nIdx] && !near[nIdx] && !inVisited[nIdx]) { inVisited[nIdx] = 1; d[nIdx] = base; workQueue[inTail++] = nIdx; } }
    if (j > 0) { const nIdx = idx - nx; if (!outside[nIdx] && !near[nIdx] && !inVisited[nIdx]) { inVisited[nIdx] = 1; d[nIdx] = base; workQueue[inTail++] = nIdx; } }
    if (j < ny - 1) { const nIdx = idx + nx; if (!outside[nIdx] && !near[nIdx] && !inVisited[nIdx]) { inVisited[nIdx] = 1; d[nIdx] = base; workQueue[inTail++] = nIdx; } }
    if (k > 0) { const nIdx = idx - nyNx; if (!outside[nIdx] && !near[nIdx] && !inVisited[nIdx]) { inVisited[nIdx] = 1; d[nIdx] = base; workQueue[inTail++] = nIdx; } }
    if (k < nz - 1) { const nIdx = idx + nyNx; if (!outside[nIdx] && !near[nIdx] && !inVisited[nIdx]) { inVisited[nIdx] = 1; d[nIdx] = base; workQueue[inTail++] = nIdx; } }
  }
  return new SdfGrid(min, cell, dims, d);
}

/**
 * Distance and outward normal of a collider at a point in its own frame.
 * A primitive's distance is exact everywhere, so it answers wherever it is
 * asked: cloth just off it (within its thickness) needs the contact, for its
 * standoff and its friction, before it is inside. Only a mesh's grid has an
 * end, and it says so.
 */
export function colliderContactInto(c: Collider, lx: number, ly: number, lz: number, out: ContactOut): boolean {
  return primitiveInto(c.shape, lx, ly, lz, out);
}

/**
 * Most a collider's distance can change per metre a point moves (in its
 * frame, which a pose only turns and moves): 1 for the exact distances, the
 * grid's own bound for a mesh, none known (Infinity) for the ellipsoid, whose
 * distance is an estimate.
 */
export function colliderLipschitz(c: Collider): number {
  switch (c.shape.kind) {
    case 'sdf': return c.shape.grid.lipschitz();
    case 'ellipsoid': return Infinity;
    default: return 1;
  }
}

export function colliderContact(c: Collider, local: number[]): Contact | null {
  const tmp: ContactOut = { d: 0, nx: 0, ny: 0, nz: 0 };
  return colliderContactInto(c, local[0], local[1], local[2], tmp) ? { d: tmp.d, n: [tmp.nx, tmp.ny, tmp.nz] } : null;
}

const fnvBuf = new Float32Array(1);
const fnvU32 = new Uint32Array(fnvBuf.buffer);
function hashMeshArrays(yUp: boolean, v: ArrayLike<number>, f: ArrayLike<number>): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < v.length; i++) {
    fnvBuf[0] = v[i];
    h = Math.imul(h ^ fnvU32[0], 0x01000193) >>> 0;
  }
  for (let i = 0; i < f.length; i++) h = Math.imul(h ^ f[i], 0x01000193) >>> 0;
  return `${yUp}:${v.length}:${f.length}:${h.toString(16)}`;
}

/**
 * A mesh as a collider: a signed-distance grid of it, cached by its data.
 * `yUp` for the scene graph's Three.js vertices; MuJoCo's are already Z-up.
 */
export function meshShape(v: ArrayLike<number>, f: ArrayLike<number>, yUp: boolean): { shape: ColliderShape; bounds: { min: number[]; max: number[] } } {
  const key = hashMeshArrays(yUp, v, f);
  let grid = gridCache.get(key);
  if (!grid) {
    const pts: number[][] = [];
    for (let i = 0; i < v.length; i += 3) pts.push(yUp ? threeToZUp(v, i) : [v[i], v[i + 1], v[i + 2]]);
    grid = buildSdf(pts, f);
    if (gridCache.size > 64) gridCache.clear();
    gridCache.set(key, grid);
  }
  const max = [0, 1, 2].map((a) => grid!.min[a] + (grid!.dims[a] - 1) * grid!.cell);
  return { shape: { kind: 'sdf', grid }, bounds: { min: grid.min.slice(), max } };
}

/** The drawn mesh geoms of the scene's bodies (not cloth), by name: what a mesh collider should be made of. */
export function sceneMeshGeoms(nodes: SceneNode[]): { name: string; friction: number }[] {
  const out: { name: string; friction: number }[] = [];
  const visit = (list: SceneNode[]) => {
    for (const n of list) {
      if (!n.cloth && !n.isPulleyRope) {
        if (n.isWedge && n.geoms?.length) {
          const g = n.geoms[0];
          if (g.role !== 'collision' && g.csg !== 'difference') out.push({ name: g.name, friction: g.friction?.[0] ?? 0.6 });
        } else {
          for (const g of resolveCsgGeoms(n, 'render')) {
            if (g.type === 'mesh' && g.role !== 'collision' && g.csg !== 'difference') out.push({ name: g.name, friction: g.friction?.[0] ?? 0.6 });
          }
        }
      }
      if (n.children) visit(n.children);
    }
  };
  visit(nodes);
  return out;
}

// ---------------------------------------------------------------------------
// From the scene graph.

const threeToZUp = (v: ArrayLike<number>, i: number) => [v[i], -v[i + 2], v[i + 1]];

function shapeOf(g: SceneGeom): { shape: ColliderShape; local: THREE.Matrix4; bounds: { min: number[]; max: number[] } } | null {
  const s = g.size ?? [];
  const local = g.fromto ? new THREE.Matrix4() : bodyLocalMatrix(g);
  const box = (h: number[]) => ({ min: h.map((v) => -v), max: h.slice() });
  switch (g.type) {
    case 'sphere': return { shape: { kind: 'sphere', r: s[0] }, local, bounds: box([s[0], s[0], s[0]]) };
    case 'ellipsoid': return { shape: { kind: 'ellipsoid', r: [s[0], s[1], s[2]] }, local, bounds: box([s[0], s[1], s[2]]) };
    case 'box': return { shape: { kind: 'box', half: [s[0], s[1], s[2]] }, local, bounds: box([s[0], s[1], s[2]]) };
    case 'plane': return { shape: { kind: 'plane' }, local, bounds: { min: [-1e9, -1e9, -1e9], max: [1e9, 1e9, 1e9] } };
    case 'capsule':
    case 'cylinder': {
      const a = g.fromto ? g.fromto.slice(0, 3) : [0, 0, -s[1]];
      const b = g.fromto ? g.fromto.slice(3, 6) : [0, 0, s[1]];
      const r = s[0];
      return {
        shape: { kind: g.type, a, b, r }, local,
        bounds: { min: [0, 1, 2].map((k) => Math.min(a[k], b[k]) - r), max: [0, 1, 2].map((k) => Math.max(a[k], b[k]) + r) },
      };
    }
    case 'mesh': {
      const v = g.vertices, f = g.faces;
      if (!v?.length || !f?.length) return null;
      return { local, ...meshShape(v, f, true) };
    }
    default: return null;
  }
}

/**
 * Every collider in the scene: the floor, and each drawn geom of each body
 * that is not cloth. Bodies are named as MuJoCo names them (the graph's).
 * Note: mesh geoms (and wedges, which compile to prism meshes in MJCF) are
 * skipped when `skipMeshes` is true so `mujocoMeshColliders` provides them
 * once from `MjModel` without duplicating when unstripped graphs are passed.
 */
export function sceneColliders(nodes: SceneNode[], floor = true, skipMeshes = false): Collider[] {
  const out: Collider[] = [];
  if (floor) out.push({ body: null, local: new THREE.Matrix4(), shape: { kind: 'plane' }, friction: 0.6, bounds: { min: [-1e9, -1e9, -1e9], max: [1e9, 1e9, 1e9] } });
  const visit = (list: SceneNode[]) => {
    for (const n of list) {
      if (!n.cloth && !n.isPulleyRope) {
        if (n.isWedge && n.geoms?.length) {
          if (!skipMeshes) {
            const g0 = n.geoms[0];
            if (g0.role !== 'collision' && g0.csg !== 'difference') {
              const { vertices, faces } = generateWedgeMeshData(n.width || 2.0, n.depth || 1.0, n.height || 0.5);
              const s = shapeOf({ ...g0, type: 'mesh', vertices, faces });
              if (s) out.push({ name: g0.name, body: n.name || n.id, friction: g0.friction?.[0] ?? 0.6, ...s });
            }
          }
        } else {
          for (const g of resolveCsgGeoms(n, 'render')) {
            if (g.role === 'collision' || g.csg === 'difference') continue;
            if (skipMeshes && g.type === 'mesh') continue;
            const s = shapeOf(g);
            if (s) out.push({ name: g.name, body: n.name || n.id, friction: g.friction?.[0] ?? 0.6, ...s });
          }
        }
      }
      if (n.children) visit(n.children);
    }
  };
  visit(nodes);
  return out;
}

/**
 * Draws cloth (utils/cloth): one closed manifold slab per piece, its vertices
 * read each frame from the worker's flexvert_xpos. Mounted inside SceneLayer's
 * Z-up group, so MuJoCo's world coordinates go in as they are.
 *
 * The slab has outward CCW triangles on both faces plus boundary side walls, so
 * `THREE.FrontSide` draws both the inside and outside of the cloth cleanly while
 * culling interior back-faces.
 */
import { memo, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { useFrame, useThree, type ThreeEvent } from '@react-three/fiber';
import * as THREE from 'three';
import { useStore } from '../../store/useStore';
import { useCapture } from '../../store/captureStore';
import { useGarmentSculpt } from '../../store/garmentSculptStore';
import type { SceneGraph, SceneNode } from '../../types/scene';
import type { SceneFabric } from '../../types/cloth';
import type { DataMirror, FrameFlagWindow, ModelMirror } from '../../types/sceneLayer';
import type { FlexInfo } from '../../workers/physicsWorkerProtocol';
import { fabricLook, resolveFabricLook, sceneFabricMaterial } from '../../utils/cloth/clothFabrics';
import { garmentPieceInside, garmentPieceRgba, garmentSettings, liningSettings, quiltingSettings } from '../../utils/cloth/garments';
import { useClothSculpt } from './useClothSculpt';
import { useClothGrab } from './useClothGrab';
import { useClothTrims } from './clothTrims';
import { GarmentGizmos } from './GarmentGizmos';
import { fillFaceUv, fillSlabFaceUv, useClothFaceMaterial } from './clothFaceMaterial';

/** Stitched points further apart than this are still being sewn, and drawn where they are. */
const MEET = 0.03;
/** Dihedral cosine threshold below which adjacent triangles split shading normals (~105°), keeping 60°–100° elbow wrinkles smooth while sharpening folded-back creases. */
const CREASE_COS = -0.258819;
/** Conservative per-corner threshold against vertex average normal: cos(52.5°) guarantees pairwise angle <= 105°. */
const CREASE_FAST_COS = 0.6087614;

/** Precomputed topology metadata attached to a per-corner cloth slab geometry (`g.userData.clothSlab`). */
export interface ClothSlabMeta {
  vertCount: number;
  triCount: number;
  elems: number[];
  boundary: Int32Array;
  vTriOff: Int32Array;
  vTris: Int32Array;
  cornerVert: Int32Array;
}

/** Reusable per-piece scratch buffers for zero-GC `syncClothSlabGeometry` updates. */
export interface ClothSlabScratch {
  p: Float32Array;
  n: Float32Array;
  maxH?: Float32Array;
  areaSum?: Float32Array;
  topP?: Float32Array;
  botP?: Float32Array;
  triN?: Float32Array;
  triUnitN?: Float32Array;
  isCreaseVert?: Uint8Array;
  lastGeom?: THREE.BufferGeometry;
}

interface Props {
  model: ModelMirror | null;
  data: DataMirror | null;
  sceneGraph: SceneGraph | null;
}

/** Cloth bodies by name, with ancestor visibility resolved. */
function clothNodes(
  nodes: SceneNode[] | undefined,
  hidden: Set<string>,
  ancestorHidden = false,
  out = new Map<string, { node: SceneNode; hidden: boolean }>(),
) {
  for (const n of nodes ?? []) {
    const isHidden = ancestorHidden || hidden.has(n.id);
    if (n.cloth) out.set(n.name || n.id, { node: n, hidden: isHidden });
    clothNodes(n.children, hidden, isHidden, out);
  }
  return out;
}

/** Live visual rgba from `node.cloth` so colour edits never require a worker rebuild. */
function livePieceRgba(node: SceneNode | undefined, flex: FlexInfo, pieceName: string): number[] {
  if (node?.cloth?.garment) {
    // A piece's own colour (pieceFabrics, an attachment's, a pocket's), or the garment's shaded as it was built (a back, a pocket).
    const own = garmentPieceRgba(node.cloth.garment, pieceName);
    if (own) return own;
    // Its lining's pieces take the lining's colour, live.
    if (flex.role === 'lining') return liningSettings(node.cloth.garment)?.rgba ?? flex.rgba;
    if (flex.tint === undefined) return flex.rgba;
    const c = garmentSettings(node.cloth.garment).rgba, k = flex.tint;
    return [c[0] * k, c[1] * k, c[2] * k, c[3] ?? 1];
  }
  if (node?.cloth?.pieces?.length) {
    return node.cloth.pieces.find((p) => p.name === pieceName)?.rgba ?? flex.rgba;
  }
  return flex.rgba;
}

/** How a piece looks, live from its node: its colour and print, and its face toward the body where that is its own (two-sided fabric). */
// eslint-disable-next-line react-refresh/only-export-components
export function clothPieceLook(node: SceneNode | undefined, flex: FlexInfo, pieceName: string) {
  const rgba = livePieceRgba(node, flex, pieceName);
  const pieceSpec = node?.cloth?.pieces?.find((p) => p.name === pieceName);
  const draft = node?.cloth?.garment;
  const pattern = node?.cloth
    ? (pieceSpec?.pattern ?? (draft ? (flex.role === 'lining' ? liningSettings(draft)?.pattern : draft.pattern) : node.cloth.pattern))
    : flex.pattern;
  const inside = draft ? garmentPieceInside(draft, pieceName, flex.role) : undefined;
  const insideRgba = inside?.rgba ? [inside.rgba[0], inside.rgba[1], inside.rgba[2], rgba[3] ?? 1] : rgba;
  const insidePattern = inside ? inside.pattern : pattern;
  return { rgba, pattern, inside, insideRgba, insidePattern };
}

/** Physical half-thickness (metres) of a cloth piece from its real fabric material (`0.1 mm` ripstop .. `0.8 mm` velvet). */
// eslint-disable-next-line react-refresh/only-export-components
export function clothPieceHalfThickness(flex: Pick<FlexInfo, 'material' | 'role'>, node?: SceneNode, fabrics?: readonly SceneFabric[]): number {
  const overrideT = node?.cloth?.materialOverrides?.thickness;
  const matT = sceneFabricMaterial(flex.material, fabrics).thickness;
  let half = Math.max(5e-5, (overrideT ?? matT) * 0.5);
  const draft = node?.cloth?.garment;
  if (draft?.lining && !flex.role) {
    const q = quiltingSettings(draft);
    const hasQuiltPuff = !!q && q.puff > 0;
    const lin = !hasQuiltPuff ? liningSettings(draft) : null;
    if (lin) half += sceneFabricMaterial(lin.material, fabrics).thickness * 0.5;
  }
  return half;
}

/** Synced cloth slab geometry from `src` (`flexvert_xpos`), returning `true` only when vertex positions changed. */
// eslint-disable-next-line react-refresh/only-export-components
export function syncClothSlabGeometry(
  g: THREE.BufferGeometry,
  flex: FlexInfo,
  src: ArrayLike<number>,
  sewn: [number, number[]][],
  scratch: ClothSlabScratch,
  halfThickness = clothPieceHalfThickness(flex),
  sculptOffsets?: ReadonlyMap<number, [number, number, number]>,
): boolean {
  const N = flex.vertnum;
  if (src.length < 3 * (flex.vertadr + N)) return false;
  const pos = g.attributes.position as THREE.BufferAttribute;
  const arr = pos.array as Float32Array;
  const { p, n } = scratch;
  if (scratch.maxH?.length !== N) scratch.maxH = new Float32Array(N);
  if (scratch.areaSum?.length !== N) scratch.areaSum = new Float32Array(N);
  const maxH = scratch.maxH;
  const areaSum = scratch.areaSum;
  const meta = g.userData?.clothSlab as ClothSlabMeta | undefined;
  const elems = flex.elems, nElems = elems.length, T = nElems / 3;
  if (meta) {
    if (scratch.topP?.length !== 3 * N) scratch.topP = new Float32Array(3 * N);
    if (scratch.botP?.length !== 3 * N) scratch.botP = new Float32Array(3 * N);
    if (scratch.triN?.length !== 3 * T) scratch.triN = new Float32Array(3 * T);
    if (scratch.triUnitN?.length !== 3 * T) scratch.triUnitN = new Float32Array(3 * T);
    if (scratch.isCreaseVert?.length !== N) scratch.isCreaseVert = new Uint8Array(N);
  }
  const o = 3 * flex.vertadr;
  for (let i = 0; i < 3 * N; i++) p[i] = src[o + i];
  // A stitched vertex is drawn where it and its partners meet, once they
  // nearly have: before (pieces laid out apart, still being sewn) each is
  // drawn where it is, or every seam edge was dragged to the midpoint.
  const meet2 = MEET * MEET;
  for (let si = 0; si < sewn.length; si++) {
    const entry = sewn[si], v = entry[0], ps = entry[1], v3 = 3 * v;
    const vx = src[o + v3], vy = src[o + v3 + 1], vz = src[o + v3 + 2];
    let far = false;
    for (let pi = 0; pi < ps.length; pi++) {
      const q3 = 3 * ps[pi];
      const dx = src[q3] - vx, dy = src[q3 + 1] - vy, dz = src[q3 + 2] - vz;
      if (dx * dx + dy * dy + dz * dz > meet2) { far = true; break; }
    }
    if (far) continue;
    let sx = vx, sy = vy, sz = vz;
    for (let pi = 0; pi < ps.length; pi++) {
      const q3 = 3 * ps[pi];
      sx += src[q3]; sy += src[q3 + 1]; sz += src[q3 + 2];
    }
    const inv = 1 / (ps.length + 1);
    p[v3] = sx * inv; p[v3 + 1] = sy * inv; p[v3 + 2] = sz * inv;
  }
  // Live two-phase garment sculpting offsets (60 fps main-thread preview before Apply & Re-drape).
  if (sculptOffsets && sculptOffsets.size > 0) {
    const adr = flex.vertadr;
    for (let i = 0; i < N; i++) {
      const off = sculptOffsets.get(adr + i);
      if (off) {
        const i3 = 3 * i;
        p[i3] += off[0];
        p[i3 + 1] += off[1];
        p[i3 + 2] += off[2];
      }
    }
  }
  // Area-weighted normals of the middle surface; the two faces half the thickness along them.
  const prevNormal = g.attributes.normal as THREE.BufferAttribute | undefined;
  n.fill(0);
  areaSum.fill(0);
  const triN = meta ? scratch.triN! : null;
  const triUnitN = meta ? scratch.triUnitN! : null;
  for (let t = 0; t < nElems; t += 3) {
    const ia = elems[t], ib = elems[t + 1], ic = elems[t + 2];
    const a = 3 * ia, b = 3 * ib, c = 3 * ic;
    const ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2];
    const vx = p[c] - p[a], vy = p[c + 1] - p[a + 1], vz = p[c + 2] - p[a + 2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const area = Math.sqrt(nx * nx + ny * ny + nz * nz);
    n[a] += nx; n[a + 1] += ny; n[a + 2] += nz;
    n[b] += nx; n[b + 1] += ny; n[b + 2] += nz;
    n[c] += nx; n[c + 1] += ny; n[c + 2] += nz;
    areaSum[ia] += area; areaSum[ib] += area; areaSum[ic] += area;
    if (triN && triUnitN) {
      triN[t] = nx; triN[t + 1] = ny; triN[t + 2] = nz;
      const invA = area > 1e-12 ? 1 / area : 0;
      triUnitN[t] = nx * invA; triUnitN[t + 1] = ny * invA; triUnitN[t + 2] = nz * invA;
    }
  }
  // Normalize middle-surface vertex normals in place and clamp `h_i` across curved/sharp folds so
  // opposite-facing 180-degree creases (low normal coherence) never extrude sideways spikes.
  for (let i = 0; i < N; i++) {
    const i3 = 3 * i, nx = n[i3], ny = n[i3 + 1], nz = n[i3 + 2];
    const l = Math.sqrt(nx * nx + ny * ny + nz * nz);
    const invL = l > 0 ? 1 / l : 1;
    n[i3] = nx * invL;
    n[i3 + 1] = ny * invL;
    n[i3 + 2] = nz * invL;
    const aSum = areaSum[i];
    const coh = aSum > 1e-12 ? Math.min(1, l / aSum) : 1;
    maxH[i] = coh < 0.5 ? halfThickness * Math.max(0.04, 4 * coh * coh) : halfThickness;
  }
  for (let t = 0; t < nElems; t += 3) {
    const ia = elems[t], ib = elems[t + 1], ic = elems[t + 2];
    const a3 = 3 * ia, b3 = 3 * ib, c3 = 3 * ic;
    // Edge (ia, ib)
    if (n[a3] * n[b3] + n[a3 + 1] * n[b3 + 1] + n[a3 + 2] * n[b3 + 2] < 0.995) {
      const dx = p[b3] - p[a3], dy = p[b3 + 1] - p[a3 + 1], dz = p[b3 + 2] - p[a3 + 2];
      const len2 = dx * dx + dy * dy + dz * dz;
      if (len2 > 1e-10) {
        const pinch = Math.abs(dx * (n[b3] - n[a3]) + dy * (n[b3 + 1] - n[a3 + 1]) + dz * (n[b3 + 2] - n[a3 + 2]));
        if (pinch > 1e-6) {
          const safeH = Math.max(2e-5, (0.35 * len2) / pinch);
          if (safeH < maxH[ia]) maxH[ia] = safeH;
          if (safeH < maxH[ib]) maxH[ib] = safeH;
        }
      }
    }
    // Edge (ib, ic)
    if (n[b3] * n[c3] + n[b3 + 1] * n[c3 + 1] + n[b3 + 2] * n[c3 + 2] < 0.995) {
      const dx = p[c3] - p[b3], dy = p[c3 + 1] - p[b3 + 1], dz = p[c3 + 2] - p[b3 + 2];
      const len2 = dx * dx + dy * dy + dz * dz;
      if (len2 > 1e-10) {
        const pinch = Math.abs(dx * (n[c3] - n[b3]) + dy * (n[c3 + 1] - n[b3 + 1]) + dz * (n[c3 + 2] - n[b3 + 2]));
        if (pinch > 1e-6) {
          const safeH = Math.max(2e-5, (0.35 * len2) / pinch);
          if (safeH < maxH[ib]) maxH[ib] = safeH;
          if (safeH < maxH[ic]) maxH[ic] = safeH;
        }
      }
    }
    // Edge (ic, ia)
    if (n[c3] * n[a3] + n[c3 + 1] * n[a3 + 1] + n[c3 + 2] * n[a3 + 2] < 0.995) {
      const dx = p[a3] - p[c3], dy = p[a3 + 1] - p[c3 + 1], dz = p[a3 + 2] - p[c3 + 2];
      const len2 = dx * dx + dy * dy + dz * dz;
      if (len2 > 1e-10) {
        const pinch = Math.abs(dx * (n[a3] - n[c3]) + dy * (n[a3 + 1] - n[c3 + 1]) + dz * (n[a3 + 2] - n[c3 + 2]));
        if (pinch > 1e-6) {
          const safeH = Math.max(2e-5, (0.35 * len2) / pinch);
          if (safeH < maxH[ic]) maxH[ic] = safeH;
          if (safeH < maxH[ia]) maxH[ia] = safeH;
        }
      }
    }
  }
  const N3 = 3 * N;
  if (!meta) {
    // Legacy 2*N indexed slab path (used by standalone unit tests constructing a 2*N indexed BufferGeometry).
    let moved = !prevNormal;
    for (let i = 0; i < N; i++) {
      const hi = maxH[i], i3 = 3 * i, b3 = i3 + N3;
      const dx = n[i3] * hi, dy = n[i3 + 1] * hi, dz = n[i3 + 2] * hi;
      const tx = Math.fround(p[i3] + dx), ty = Math.fround(p[i3 + 1] + dy), tz = Math.fround(p[i3 + 2] + dz);
      const bx = Math.fround(p[i3] - dx), by = Math.fround(p[i3 + 1] - dy), bz = Math.fround(p[i3 + 2] - dz);
      if (arr[i3] !== tx || arr[i3 + 1] !== ty || arr[i3 + 2] !== tz || arr[b3] !== bx || arr[b3 + 1] !== by || arr[b3 + 2] !== bz) moved = true;
      arr[i3] = tx; arr[i3 + 1] = ty; arr[i3 + 2] = tz;
      arr[b3] = bx; arr[b3 + 1] = by; arr[b3 + 2] = bz;
    }
    if (!moved) return false;
    pos.needsUpdate = true;
    let normal = prevNormal;
    if (!normal || normal.count !== 2 * N) {
      normal = new THREE.BufferAttribute(new Float32Array(6 * N), 3);
      g.setAttribute('normal', normal);
    }
    const na = normal.array as Float32Array;
    for (let i = 0; i < N3; i++) { na[i] = n[i]; na[i + N3] = -n[i]; }
    normal.needsUpdate = true;
    g.boundingSphere = null;
    g.boundingBox = null;
    return true;
  }

  // Per-corner crease-split slab path: O(N) unchanged-frame fast path, zero GC per frame.
  const topP = scratch.topP!;
  const botP = scratch.botP!;
  let moved = !prevNormal || scratch.lastGeom !== g;
  for (let i = 0; i < N; i++) {
    const hi = maxH[i], i3 = 3 * i;
    const dx = n[i3] * hi, dy = n[i3 + 1] * hi, dz = n[i3 + 2] * hi;
    const tx = Math.fround(p[i3] + dx), ty = Math.fround(p[i3 + 1] + dy), tz = Math.fround(p[i3 + 2] + dz);
    const bx = Math.fround(p[i3] - dx), by = Math.fround(p[i3 + 1] - dy), bz = Math.fround(p[i3 + 2] - dz);
    if (
      topP[i3] !== tx || topP[i3 + 1] !== ty || topP[i3 + 2] !== tz ||
      botP[i3] !== bx || botP[i3 + 1] !== by || botP[i3 + 2] !== bz
    ) {
      moved = true;
    }
    topP[i3] = tx; topP[i3 + 1] = ty; topP[i3 + 2] = tz;
    botP[i3] = bx; botP[i3 + 1] = by; botP[i3 + 2] = bz;
  }
  if (!moved) return false;
  scratch.lastGeom = g;

  // Scatter extruded top, bottom (reversed winding), and boundary wall positions.
  for (let c = 0; c < nElems; c++) {
    const v3 = 3 * elems[c], dst = 3 * c;
    arr[dst] = topP[v3]; arr[dst + 1] = topP[v3 + 1]; arr[dst + 2] = topP[v3 + 2];
  }
  const botBase = 3 * nElems;
  for (let t = 0; t < nElems; t += 3) {
    const a3 = 3 * elems[t], c3 = 3 * elems[t + 2], b3 = 3 * elems[t + 1];
    const dst = botBase + 3 * t;
    arr[dst] = botP[a3]; arr[dst + 1] = botP[a3 + 1]; arr[dst + 2] = botP[a3 + 2];
    arr[dst + 3] = botP[c3]; arr[dst + 4] = botP[c3 + 1]; arr[dst + 5] = botP[c3 + 2];
    arr[dst + 6] = botP[b3]; arr[dst + 7] = botP[b3 + 1]; arr[dst + 8] = botP[b3 + 2];
  }
  const wallBase = 6 * nElems;
  const boundary = meta.boundary;
  const B = boundary.length >> 1;
  for (let e = 0; e < B; e++) {
    const a3 = 3 * boundary[2 * e], b3 = 3 * boundary[2 * e + 1];
    const w = wallBase + 18 * e;
    // (a_top, b_bot, b_top, a_top, a_bot, b_bot)
    arr[w] = topP[a3]; arr[w + 1] = topP[a3 + 1]; arr[w + 2] = topP[a3 + 2];
    arr[w + 3] = botP[b3]; arr[w + 4] = botP[b3 + 1]; arr[w + 5] = botP[b3 + 2];
    arr[w + 6] = topP[b3]; arr[w + 7] = topP[b3 + 1]; arr[w + 8] = topP[b3 + 2];
    arr[w + 9] = topP[a3]; arr[w + 10] = topP[a3 + 1]; arr[w + 11] = topP[a3 + 2];
    arr[w + 12] = botP[a3]; arr[w + 13] = botP[a3 + 1]; arr[w + 14] = botP[a3 + 2];
    arr[w + 15] = botP[b3]; arr[w + 16] = botP[b3 + 1]; arr[w + 17] = botP[b3 + 2];
  }
  pos.needsUpdate = true;

  const V = pos.count;
  let normal = prevNormal;
  if (!normal || normal.count !== V) {
    normal = new THREE.BufferAttribute(new Float32Array(3 * V), 3);
    g.setAttribute('normal', normal);
  }
  const na = normal.array as Float32Array;
  // Flag vertices touching any triangle deviating > 30° from the vertex smooth normal.
  // Smooth vertices copy `n[v]` directly in O(1); crease vertices accumulate only incident
  // triangles within 60° (`dot >= 0.5`), producing crisp shading across any sharp fold.
  const isCreaseVert = scratch.isCreaseVert!;
  isCreaseVert.fill(0);
  const tUnit = triUnitN!;
  const tAreaN = triN!;
  for (let t = 0; t < T; t++) {
    const t3 = 3 * t;
    const ux = tUnit[t3], uy = tUnit[t3 + 1], uz = tUnit[t3 + 2];
    const ia = elems[t3], ib = elems[t3 + 1], ic = elems[t3 + 2];
    if (ux * n[3 * ia] + uy * n[3 * ia + 1] + uz * n[3 * ia + 2] < CREASE_FAST_COS) isCreaseVert[ia] = 1;
    if (ux * n[3 * ib] + uy * n[3 * ib + 1] + uz * n[3 * ib + 2] < CREASE_FAST_COS) isCreaseVert[ib] = 1;
    if (ux * n[3 * ic] + uy * n[3 * ic + 1] + uz * n[3 * ic + 2] < CREASE_FAST_COS) isCreaseVert[ic] = 1;
  }
  const { vTriOff, vTris } = meta;
  for (let t = 0; t < T; t++) {
    const t3 = 3 * t;
    const ux = tUnit[t3], uy = tUnit[t3 + 1], uz = tUnit[t3 + 2];
    for (let k = 0; k < 3; k++) {
      const v = elems[t3 + k];
      let nx: number, ny: number, nz: number;
      if (!isCreaseVert[v]) {
        const v3 = 3 * v;
        nx = n[v3]; ny = n[v3 + 1]; nz = n[v3 + 2];
      } else {
        let sx = 0, sy = 0, sz = 0;
        const start = vTriOff[v], end = vTriOff[v + 1];
        for (let m = start; m < end; m++) {
          const t2_3 = 3 * vTris[m];
          if (ux * tUnit[t2_3] + uy * tUnit[t2_3 + 1] + uz * tUnit[t2_3 + 2] >= CREASE_COS) {
            sx += tAreaN[t2_3];
            sy += tAreaN[t2_3 + 1];
            sz += tAreaN[t2_3 + 2];
          }
        }
        const sl = Math.sqrt(sx * sx + sy * sy + sz * sz);
        if (sl > 1e-12) {
          const invSl = 1 / sl;
          nx = sx * invSl; ny = sy * invSl; nz = sz * invSl;
        } else {
          const v3 = 3 * v;
          nx = n[v3]; ny = n[v3 + 1]; nz = n[v3 + 2];
        }
      }
      const topO = 3 * (t3 + k);
      na[topO] = nx; na[topO + 1] = ny; na[topO + 2] = nz;
      const botK = k === 0 ? 0 : 3 - k;
      const botO = botBase + 3 * (t3 + botK);
      na[botO] = -nx; na[botO + 1] = -ny; na[botO + 2] = -nz;
    }
  }
  // Outward normals on boundary side walls: normalize((p[b] - p[a]) x (n[a] + n[b])).
  for (let e = 0; e < B; e++) {
    const a3 = 3 * boundary[2 * e], b3 = 3 * boundary[2 * e + 1];
    const ex = p[b3] - p[a3], ey = p[b3 + 1] - p[a3 + 1], ez = p[b3 + 2] - p[a3 + 2];
    const mx = n[a3] + n[b3], my = n[a3 + 1] + n[b3 + 1], mz = n[a3 + 2] + n[b3 + 2];
    let wx = ey * mz - ez * my, wy = ez * mx - ex * mz, wz = ex * my - ey * mx;
    const wl = Math.sqrt(wx * wx + wy * wy + wz * wz);
    if (wl > 1e-12) {
      const invWl = 1 / wl;
      wx *= invWl; wy *= invWl; wz *= invWl;
    } else {
      wx = n[a3]; wy = n[a3 + 1]; wz = n[a3 + 2];
    }
    const w = wallBase + 18 * e;
    for (let k = 0; k < 18; k += 3) {
      na[w + k] = wx; na[w + k + 1] = wy; na[w + k + 2] = wz;
    }
  }
  normal.needsUpdate = true;
  // Its bounds only when asked (a raycast computes a missing sphere); the
  // mesh is not frustum culled, so drawing never needs them.
  g.boundingSphere = null;
  g.boundingBox = null;
  return true;
}

/**
 * A piece's slab as drawn: both faces and the walls of its open edges, its
 * flat pattern as texture coordinates on each face. Non-indexed per-corner
 * layout allows zero-GC dynamic crease-split shading normals at sharp folds
 * (`dot < 0.5`). Drawn in three groups: the outside (material 0), the face
 * toward the body (1), the walls (0).
 */
// eslint-disable-next-line react-refresh/only-export-components
export function clothSlabGeometry(flex: FlexInfo): THREE.BufferGeometry {
  const N = flex.vertnum;
  const elems = flex.elems;
  const nt = elems.length;
  const T = nt / 3;
  const seen = new Map<number, number>();
  for (let t = 0; t < nt; t += 3) for (let e = 0; e < 3; e++) {
    const a = elems[t + e], b = elems[t + ((e + 1) % 3)], k = a < b ? a * N + b : b * N + a;
    seen.set(k, (seen.get(k) ?? 0) + 1);
  }
  const boundaryList: number[] = [];
  for (let t = 0; t < nt; t += 3) for (let e = 0; e < 3; e++) {
    const a = elems[t + e], b = elems[t + ((e + 1) % 3)];
    if ((seen.get(a < b ? a * N + b : b * N + a) ?? 0) === 1) boundaryList.push(a, b);
  }
  const boundary = Int32Array.from(boundaryList);
  const B = boundary.length >> 1;
  const V = 2 * nt + 6 * B;

  // Vertex -> incident triangles CSR table for fast O(degree) crease-split normal lookup.
  const vTriOff = new Int32Array(N + 1);
  for (let c = 0; c < nt; c++) vTriOff[elems[c] + 1]++;
  for (let i = 0; i < N; i++) vTriOff[i + 1] += vTriOff[i];
  const vTris = new Int32Array(nt);
  const cursor = vTriOff.slice(0, N);
  for (let t = 0; t < T; t++) {
    const t3 = 3 * t;
    vTris[cursor[elems[t3]]++] = t;
    vTris[cursor[elems[t3 + 1]]++] = t;
    vTris[cursor[elems[t3 + 2]]++] = t;
  }

  // Corner -> local particle vertex index map (for interactive grab/sculpt raycast hits).
  const cornerVert = new Int32Array(V);
  for (let c = 0; c < nt; c++) cornerVert[c] = elems[c];
  for (let t = 0; t < nt; t += 3) {
    cornerVert[nt + t] = elems[t];
    cornerVert[nt + t + 1] = elems[t + 2];
    cornerVert[nt + t + 2] = elems[t + 1];
  }
  const wallBase = 2 * nt;
  for (let e = 0; e < B; e++) {
    const a = boundary[2 * e], b = boundary[2 * e + 1];
    const w = wallBase + 6 * e;
    cornerVert[w] = a; cornerVert[w + 1] = b; cornerVert[w + 2] = b;
    cornerVert[w + 3] = a; cornerVert[w + 4] = a; cornerVert[w + 5] = b;
  }

  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(3 * V), 3));
  g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(2 * V), 2));
  // The flat pattern in metres, both faces + walls: where the fabric's weave lies (clothWeaveTexture).
  const metres = new Float32Array(2 * V);
  const flatUv = flex.flat?.uv;
  if (flatUv && flatUv.length === N) {
    for (let c = 0; c < V; c++) {
      const u = flatUv[cornerVert[c]];
      metres[2 * c] = u[0];
      metres[2 * c + 1] = u[1];
    }
  }
  g.setAttribute('uv1', new THREE.BufferAttribute(metres, 2));
  // Outside, the face toward the body, the walls: drawn with the outside's material, the inside's, and the outside's.
  g.addGroup(0, nt, 0);
  g.addGroup(nt, nt, 1);
  g.addGroup(2 * nt, 6 * B, 0);
  g.userData.clothSlab = { vertCount: N, triCount: T, elems, boundary, vTriOff, vTris, cornerVert } satisfies ClothSlabMeta;
  return g;
}

const ClothPiece = memo(function ClothPiece({ flex, node, selected, data, partners, fabrics }: { flex: FlexInfo; node: SceneNode | undefined; selected: boolean; data: DataMirror; partners: Map<number, number[]>; fabrics: readonly SceneFabric[] | undefined }) {
  const sep = flex.name.lastIndexOf('__');
  const pieceName = sep >= 0 ? flex.name.slice(sep + 2) : flex.name;
  // This piece's stitched vertices: local index, and every vertex it is sewn to.
  const sewn = useMemo(() => {
    const out: [number, number[]][] = [];
    for (let v = 0; v < flex.vertnum; v++) {
      const p = partners.get(flex.vertadr + v);
      if (p) out.push([v, p]);
    }
    return out;
  }, [flex, partners]);
  // Drawn as a slab the sim's thickness: the surface each side of the
  // particles, closed with walls along its open edges, so a hem or a cuff
  // shows an edge. As one surface, cloth read as paper.
  const N = flex.vertnum;
  const { rgba, pattern, inside, insideRgba, insidePattern } = clothPieceLook(node, flex, pieceName);
  // Memoize slab BufferGeometry on [flex, N] alone so pattern scale/rotation/tile slider edits
  // update UVs in place without destroying and reallocating GPU position/normal/index buffers.
  const geometry = useMemo(() => clothSlabGeometry(flex), [flex]);
  const invalidate = useThree((s) => s.invalidate);
  // Mutable work buffers and the mesh as drawn, reached through refs: what
  // useMemo returns is not to be written to after render.
  const scratch = useRef<ClothSlabScratch | null>(null);
  const meshRef = useRef<THREE.Mesh>(null);
  useLayoutEffect(() => {
    const flatUv = flex.flat?.uv;
    const g = meshRef.current?.geometry;
    if (!flatUv || flatUv.length !== N || !g) return;
    const uvBuf = g.attributes.uv as THREE.BufferAttribute | undefined;
    if (!uvBuf) return;
    const uvAttr = uvBuf.array as Float32Array;
    const meta = g.userData?.clothSlab as ClothSlabMeta | undefined;
    const a = meta
      ? fillSlabFaceUv(uvAttr, flatUv, meta.elems, meta.boundary, 0, pattern)
      : fillFaceUv(uvAttr, flatUv, 0, pattern);
    const b = meta
      ? fillSlabFaceUv(uvAttr, flatUv, meta.elems, meta.boundary, 1, insidePattern)
      : fillFaceUv(uvAttr, flatUv, 1, insidePattern);
    if (a || b) {
      uvBuf.needsUpdate = true;
      invalidate();
    }
  }, [geometry, flex, N, pattern, insidePattern, invalidate]);
  // Trims ride on the cloth (clothTrims), placed from it each time it is drawn.
  const trims = useClothTrims(flex, rgba);
  useEffect(() => () => geometry.dispose(), [geometry]);
  const weave = !!flex.flat?.uv;
  // A scene fabric takes its weave normal map from its base, and its resolved look from base + look overrides.
  const weaveBase = fabricLook(flex.material, fabrics);
  const look = resolveFabricLook(flex.material, fabrics);
  const insideWeaveBase = inside?.material ? fabricLook(inside.material, fabrics) : weaveBase;
  const insideLook = inside?.material ? resolveFabricLook(inside.material, fabrics) : look;
  const material = useClothFaceMaterial(weaveBase, look, flex.rgba, weave, rgba, pattern, selected, invalidate);
  const insideMaterial = useClothFaceMaterial(insideWeaveBase, insideLook, flex.rgba, weave, insideRgba, insidePattern, selected, invalidate);
  const materials = useMemo(() => [material, insideMaterial], [material, insideMaterial]);

  // Positions before the first frame too, so a paused scene shows its cloth.
  // Read from the store, not the prop: after a rebuild this mounts with the
  // new layout before the prop catches up with the new buffers, and filled
  // from the old ones it drew nothing until the next render.
  const sculptVersion = useGarmentSculpt((s) => (node && s.sessionNodeId === node.id ? s.sessionVersion : 0));
  const filled = useRef(false);
  const lastSyncRef = useRef<{
    geometry: THREE.BufferGeometry;
    trimsKey: unknown;
    flex: FlexInfo;
    sewn: [number, number[]][];
    src: ArrayLike<number>;
    time: number;
    zips: DataMirror['clothZips'];
    sculptVersion: number;
  } | null>(null);
  const sync = (): boolean => {
    const liveData = (useStore.getState().data as DataMirror | null) ?? data;
    const src = liveData?.flexvert_xpos ?? data.flexvert_xpos;
    if (!src || src.length < 3 * (flex.vertadr + N)) return false;
    const g = meshRef.current?.geometry;
    if (!g) return false;
    const time = liveData?.time ?? data.time ?? -1;
    const zips = liveData?.clothZips ?? data.clothZips;
    const curSculptVer = node && useGarmentSculpt.getState().sessionNodeId === node.id ? useGarmentSculpt.getState().sessionVersion : 0;
    const prev = lastSyncRef.current;
    // Fast O(1) short-circuit when re-rendering a paused scene whose buffers,
    // geometry, trims, and timestamp are identical to the last synced commit.
    if (
      filled.current &&
      prev &&
      prev.geometry === g &&
      prev.trimsKey === trims.objects &&
      prev.flex === flex &&
      prev.sewn === sewn &&
      prev.src === src &&
      prev.time === time &&
      prev.zips === zips &&
      prev.sculptVersion === curSculptVer
    ) {
      return false;
    }
    filled.current = true;
    if (scratch.current?.p.length !== 3 * N) scratch.current = { p: new Float32Array(3 * N), n: new Float32Array(3 * N) };
    const { p, n } = scratch.current;
    const halfThickness = clothPieceHalfThickness(flex, node, fabrics);
    const sculptOffsets = curSculptVer > 0 ? useGarmentSculpt.getState().offsets : undefined;
    const geomChanged = syncClothSlabGeometry(g, flex, src, sewn, scratch.current, halfThickness, sculptOffsets);
    const trimsChanged = trims.place(p, n, halfThickness, zips);
    lastSyncRef.current = {
      geometry: g,
      trimsKey: trims.objects,
      flex,
      sewn,
      src,
      time,
      zips,
      sculptVersion: curSculptVer,
    };
    return geomChanged || trimsChanged;
  };
  void sculptVersion;
  // A layout effect, so the new geometry is filled in the commit that made it.
  // Any rebuild hands this a new flex, and from a passive effect a frame could
  // land first: the cloth gone and its trims a box round the legs.
  // And a frame asked for only when geometry or trims actually changed: while
  // paused, unrelated React re-renders must leave buffer versions untouched so
  // PathTracedView does not treat them as body movement and restart settling.
  useLayoutEffect(() => {
    if (sync()) invalidate();
  });
  const lastTime = useRef(-1);
  useFrame(() => {
    if ((window as FrameFlagWindow).DISABLE_USEFRAME) return;
    // Only when the cloth has moved (normals over thousands of triangles are
    // not free), or while it has never been drawn.
    if (filled.current && data.time === lastTime.current) return;
    lastTime.current = data.time ?? -1;
    sync();
  });

  const sculpt = useClothSculpt(node, flex);
  const grab = useClothGrab(node?.id, flex);
  const onClick = (e: ThreeEvent<MouseEvent>) => {
    if (!node) return;
    e.stopPropagation();
    if (useStore.getState().paintMode) return;
    useStore.getState().setSelectedNodeId(node.id);
  };
  return (
    <>
      <mesh
        ref={meshRef}
        name={pieceName}
        userData={{
          geomName: pieceName,
          clothVertCount: N,
          clothTriCount: flex.elems.length / 3,
          ...(node ? { bodyId: node.id } : {}),
        }}
        geometry={geometry}
        material={inside ? materials : material}
        frustumCulled={false}
        castShadow
        receiveShadow
        onClick={onClick}
        onPointerDown={grab.onPointerDown}
        {...sculpt.handlers}
      />
      {sculpt.overlay}
      {trims.objects.map((o, i) => <primitive key={i} object={o} />)}
    </>
  );
});

export function ClothLayer({ model, data, sceneGraph }: Props) {
  const selectedNodeId = useStore((s) => s.selectedNodeId);
  const extraSelectedIds = useStore((s) => s.extraSelectedIds);
  const hiddenNodeIds = useStore((s) => s.hiddenNodeIds);
  const cleanCapture = useCapture((s) => s.clean);
  const byName = useMemo(
    () => clothNodes(sceneGraph?.nodes, new Set(hiddenNodeIds)),
    [sceneGraph, hiddenNodeIds],
  );
  const stitches = model?.clothStitches;
  const partners = useMemo(() => {
    const m = new Map<number, number[]>();
    const add = (a: number, b: number) => { const l = m.get(a); if (l) l.push(b); else m.set(a, [b]); };
    for (let i = 0; i + 1 < (stitches?.length ?? 0); i += 2) { add(stitches![i], stitches![i + 1]); add(stitches![i + 1], stitches![i]); }
    return m;
  }, [stitches]);
  const flexes = model?.flexes;
  const selectedIds = useMemo(
    () => new Set([...(selectedNodeId ? [selectedNodeId] : []), ...extraSelectedIds]),
    [selectedNodeId, extraSelectedIds],
  );
  // Group pieces under `<group name={node.id}>` so per-node STL export,
  // Hi-Res SelectionOutline, and TransformGizmo find every cloth body cleanly.
  const groupedEntries = useMemo(() => {
    if (!flexes?.length) return [];
    const grouped = new Map<string, { node?: SceneNode; items: FlexInfo[] }>();
    for (const flex of flexes) {
      if (!flex.vertnum || !flex.elems.length) continue;
      const entry = byName.get(flex.name.slice(0, flex.name.lastIndexOf('__')));
      if (entry?.hidden) continue;
      const key = entry?.node.id ?? `__loose__:${flex.name}`;
      let g = grouped.get(key);
      if (!g) {
        g = { node: entry?.node, items: [] };
        grouped.set(key, g);
      }
      g.items.push(flex);
    }
    return [...grouped.entries()];
  }, [flexes, byName]);
  if (!groupedEntries.length || !data) return null;
  return (
    <>
      {groupedEntries.map(([key, { node, items }]) => {
        const selected = !cleanCapture && !!node && selectedIds.has(node.id);
        const children = items.map((flex) => (
          <ClothPiece key={flex.name} flex={flex} node={node} selected={selected} data={data} partners={partners} fabrics={sceneGraph?.fabrics} />
        ));
        return node ? (
          <group key={node.id} name={node.id} userData={{ bodyId: node.id }}>
            {children}
            {selected && node.cloth?.garment && <GarmentGizmos node={node} />}
          </group>
        ) : (
          <group key={key}>{children}</group>
        );
      })}
    </>
  );
}

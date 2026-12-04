/**
 * The material one face of a cloth piece is drawn with (ClothLayer): its
 * fabric's look, its colour and opacity, its print, and the selection glow,
 * kept live without rebuilding the shader. A piece of two-sided fabric draws
 * its face toward the body with a second one (GarmentFace).
 */
import { useEffect, useMemo } from 'react';
import * as THREE from 'three';
import type { ClothMaterialName, ClothPatternPrint, ResolvedFabricLook } from '../../types/cloth';
import { acquirePrintTexture } from './clothPrintTexture';
import { weaveTexture } from './clothWeaveTexture';

const SPARKLE_SIZE = 128;
const SPARKLE_TILE = 0.04; // 4 cm repeat in metres (uv1)
const sparkleCache = new Map<number, THREE.DataTexture>();

/** Deterministic hash in [0, 1) for procedural sparkle flecks. */
const sparkleHash = (i: number, j: number) => {
  const s = Math.sin(i * 127.1 + j * 311.7) * 43758.5453;
  return s - Math.floor(s);
};

/**
 * Procedural micro-glint roughness map shared across all sparkly fabrics at the
 * same quantized intensity (20 buckets, pure DataTexture, no DOM required).
 * Non-glint texels stay at 255 (base roughness); sparse 2×2 micro-facets drop
 * toward mirror roughness so sequins / glitter / lurex catch sharp specular glints.
 */
export function sparkleRoughnessTexture(intensity: number): THREE.DataTexture {
  const bucket = Math.max(1, Math.min(20, Math.round(intensity * 20)));
  let tex = sparkleCache.get(bucket);
  if (tex) return tex;
  const s = bucket / 20;
  const density = 0.06 + 0.14 * s;
  const px = new Uint8Array(SPARKLE_SIZE * SPARKLE_SIZE * 4);
  for (let j = 0; j < SPARKLE_SIZE; j++) {
    const cj = j >> 1;
    const row = j * SPARKLE_SIZE;
    for (let i = 0; i < SPARKLE_SIZE; i++) {
      const ci = i >> 1;
      const h = sparkleHash(ci, cj);
      let v = 255;
      if (h < density) {
        const strength = 1 - (h / density) * 0.35;
        v = Math.max(12, Math.round((1 - 0.92 * s * strength) * 255));
      }
      const o = 4 * (row + i);
      px[o] = v;
      px[o + 1] = v;
      px[o + 2] = v;
      px[o + 3] = 255;
    }
  }
  tex = new THREE.DataTexture(px, SPARKLE_SIZE, SPARKLE_SIZE, THREE.RGBAFormat);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = 8;
  tex.channel = 1;
  tex.repeat.set(1 / SPARKLE_TILE, 1 / SPARKLE_TILE);
  tex.needsUpdate = true;
  sparkleCache.set(bucket, tex);
  return tex;
}

/**
 * Apply resolved fabric look properties (roughness, clearcoat, sheen, metalness,
 * sparkle, transmission, pile) to a `MeshPhysicalMaterial` in place. Leaves
 * `opacity` / `transparent` / `depthWrite` to `applyMaterialAlpha`.
 */
export function applyFabricLook(mat: THREE.MeshPhysicalMaterial, look: ResolvedFabricLook, weave: boolean): void {
  const { roughness, clearcoat, sheen, metalness, sparkle, transmission, pile } = look;
  const prevRoughnessMap = mat.roughnessMap;
  const prevTransmission = mat.transmission > 0;
  const prevIridescence = mat.iridescence > 0;
  const prevClearcoat = mat.clearcoat > 0;
  const prevSheen = mat.sheen > 0;

  mat.roughness = Math.min(1, roughness + pile * 0.15 * (1 - roughness));
  mat.metalness = metalness;
  mat.clearcoat = Math.max(clearcoat, sparkle * 0.5);
  mat.clearcoatRoughness = Math.max(0.05, 0.35 - 0.25 * sparkle);
  mat.sheen = Math.max(sheen, pile);
  mat.sheenRoughness = Math.max(0.15, 0.85 - 0.5 * pile);
  mat.transmission = transmission;
  mat.ior = transmission > 0 ? 1.45 : 1.5;
  mat.thickness = transmission > 0 ? 0.002 : 0;
  mat.iridescence = Math.min(1, sparkle * 0.65);
  mat.iridescenceIOR = 1.6;
  mat.roughnessMap = sparkle > 0 && weave ? sparkleRoughnessTexture(sparkle) : null;
  if (weave) {
    const ns = 0.6 + 0.45 * pile;
    mat.normalScale.set(ns, ns);
  }

  if (
    mat.roughnessMap !== prevRoughnessMap ||
    (mat.transmission > 0) !== prevTransmission ||
    (mat.iridescence > 0) !== prevIridescence ||
    (mat.clearcoat > 0) !== prevClearcoat ||
    (mat.sheen > 0) !== prevSheen
  ) {
    mat.needsUpdate = true;
  }
}

function applyMaterialAlpha(mat: THREE.MeshPhysicalMaterial, alpha: number): void {
  const translucent = alpha < 1;
  const toggled = mat.transparent !== translucent;
  mat.opacity = alpha;
  mat.transparent = translucent;
  mat.depthWrite = !translucent;
  if (toggled) mat.needsUpdate = true;
}

/**
 * A face's material: made once per weave base (`weaveBase`, and `initRgba` for
 * its first colour and opacity), its look, colour, opacity, print and glow
 * updated in place after.
 */
export function useClothFaceMaterial(
  weaveBase: ClothMaterialName,
  look: ResolvedFabricLook,
  initRgba: number[],
  weave: boolean,
  rgba: number[],
  pattern: ClothPatternPrint | undefined,
  selected: boolean,
  invalidate: () => void,
): THREE.MeshPhysicalMaterial {
  // Memoized on the weave base alone so look and opacity edits update in place without shader teardown/recreation.
  const material = useMemo(() => {
    const initAlpha = initRgba[3] ?? 1;
    const translucent = initAlpha < 1;
    const mat = new THREE.MeshPhysicalMaterial({
      color: new THREE.Color(initRgba[0], initRgba[1], initRgba[2]),
      sheenColor: new THREE.Color(1, 1, 1),
      side: THREE.FrontSide,
      transparent: translucent,
      opacity: initAlpha,
      depthWrite: !translucent,
      // Its weave, where the piece has a flat pattern to lay it by.
      ...(weave ? { normalMap: weaveTexture(weaveBase), normalScale: new THREE.Vector2(0.6, 0.6) } : {}),
    });
    applyFabricLook(mat, look, weave);
    return mat;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [weaveBase, weave]);
  useEffect(() => () => material.dispose(), [material]);
  const { roughness, clearcoat, sheen, metalness, sparkle, transmission, pile } = look;
  useEffect(() => {
    applyFabricLook(material, { roughness, clearcoat, sheen, metalness, sparkle, transmission, pile }, weave);
    invalidate();
  }, [material, weave, roughness, clearcoat, sheen, metalness, sparkle, transmission, pile, invalidate]);
  const r = rgba[0], g = rgba[1], b = rgba[2], alpha = rgba[3] ?? 1;
  useEffect(() => {
    applyMaterialAlpha(material, alpha);
    invalidate();
  }, [material, alpha, invalidate]);
  useEffect(() => {
    material.emissive.set(selected ? 0x223355 : 0x000000);
  }, [material, selected]);
  const svg = pattern?.svg ?? '';
  const tile = pattern?.tile !== false;
  // Live colour updates when no SVG print overrides `material.color`.
  useEffect(() => {
    if (!svg) {
      material.color.setRGB(r, g, b);
      invalidate();
    }
  }, [material, r, g, b, svg, invalidate]);
  // A print: one texture per print and colour, shared by every panel wearing it.
  useEffect(() => {
    if (!svg || typeof document === 'undefined') return;
    const release = acquirePrintTexture({ svg, tile }, [r, g, b, alpha], (tex) => {
      material.map = tex;
      material.color.set(0xffffff);
      material.needsUpdate = true;
      invalidate();
    });
    return () => {
      release();
      material.map = null;
      material.color.setRGB(r, g, b);
      material.needsUpdate = true;
      invalidate();
    };
  }, [svg, tile, r, g, b, alpha, material, invalidate]);
  return material;
}

/**
 * The texture coordinates of one face (`half` 0 the outside, 1 the face
 * toward the body) from the flat pattern: tiled at the print's scale, or
 * fitted to the piece once, turned by its angle. True if any changed.
 */
export function fillFaceUv(uv: Float32Array, flatUv: [number, number][], half: 0 | 1, pattern: ClothPatternPrint | undefined): boolean {
  const N = flatUv.length;
  const tile = pattern?.tile !== false;
  const scale = Math.max(0.01, pattern?.scale ?? (tile ? 0.25 : 1));
  const ang = ((pattern?.angle ?? 0) * Math.PI) / 180;
  const ca = Math.cos(ang), sa = Math.sin(ang);
  let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
  for (let i = 0; i < N; i++) {
    const u = flatUv[i][0], v = flatUv[i][1];
    if (u < u0) u0 = u; if (u > u1) u1 = u; if (v < v0) v0 = v; if (v > v1) v1 = v;
  }
  const span = Math.max(1e-4, u1 - u0, v1 - v0) * scale;
  const uMid = 0.5 * (u0 + u1), vMid = 0.5 * (v0 + v1);
  const invDiv = tile ? 1 / scale : 1 / span;
  let changed = false;
  for (let i = 0; i < N; i++) {
    const du = flatUv[i][0] - uMid, dv = flatUv[i][1] - vMid;
    const tu = Math.fround((ca * du - sa * dv) * invDiv + 0.5);
    const tv = Math.fround((sa * du + ca * dv) * invDiv + 0.5);
    const o = 2 * (i + half * N);
    if (uv[o] !== tu || uv[o + 1] !== tv) changed = true;
    uv[o] = tu; uv[o + 1] = tv;
  }
  return changed;
}

/**
 * Populate per-corner `uv` coordinates on a non-indexed cloth slab (`half` 0
 * writes the outside face + boundary side walls; `half` 1 writes the reversed-
 * winding inside face). Returns `true` if any UV coordinate changed.
 */
export function fillSlabFaceUv(
  uv: Float32Array,
  flatUv: [number, number][],
  elems: ArrayLike<number>,
  boundary: ArrayLike<number>,
  half: 0 | 1,
  pattern: ClothPatternPrint | undefined,
): boolean {
  const N = flatUv.length;
  const tile = pattern?.tile !== false;
  const scale = Math.max(0.01, pattern?.scale ?? (tile ? 0.25 : 1));
  const ang = ((pattern?.angle ?? 0) * Math.PI) / 180;
  const ca = Math.cos(ang), sa = Math.sin(ang);
  let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
  for (let i = 0; i < N; i++) {
    const u = flatUv[i][0], v = flatUv[i][1];
    if (u < u0) u0 = u; if (u > u1) u1 = u; if (v < v0) v0 = v; if (v > v1) v1 = v;
  }
  const span = Math.max(1e-4, u1 - u0, v1 - v0) * scale;
  const uMid = 0.5 * (u0 + u1), vMid = 0.5 * (v0 + v1);
  const invDiv = tile ? 1 / scale : 1 / span;
  const nt = elems.length;
  let changed = false;
  const writeCorner = (corner: number, vert: number) => {
    const du = flatUv[vert][0] - uMid, dv = flatUv[vert][1] - vMid;
    const tu = Math.fround((ca * du - sa * dv) * invDiv + 0.5);
    const tv = Math.fround((sa * du + ca * dv) * invDiv + 0.5);
    const o = 2 * corner;
    if (uv[o] !== tu || uv[o + 1] !== tv) changed = true;
    uv[o] = tu; uv[o + 1] = tv;
  };
  if (half === 0) {
    for (let c = 0; c < nt; c++) writeCorner(c, elems[c]);
    const wallBase = 2 * nt;
    const B = boundary.length >> 1;
    for (let e = 0; e < B; e++) {
      const a = boundary[2 * e], b = boundary[2 * e + 1];
      const w = wallBase + 6 * e;
      writeCorner(w, a);
      writeCorner(w + 1, b);
      writeCorner(w + 2, b);
      writeCorner(w + 3, a);
      writeCorner(w + 4, a);
      writeCorner(w + 5, b);
    }
  } else {
    for (let t = 0; t < nt; t += 3) {
      writeCorner(nt + t, elems[t]);
      writeCorner(nt + t + 1, elems[t + 2]);
      writeCorner(nt + t + 2, elems[t + 1]);
    }
  }
  return changed;
}

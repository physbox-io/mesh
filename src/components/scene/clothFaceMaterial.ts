/**
 * The material one face of a cloth piece is drawn with (ClothLayer): its
 * fabric's look, its colour and opacity, its print, and the selection glow,
 * kept live without rebuilding the shader. A piece of two-sided fabric draws
 * its face toward the body with a second one (GarmentFace).
 */
import { useEffect, useMemo } from 'react';
import * as THREE from 'three';
import type { ClothMaterialName, ClothPatternPrint } from '../../types/cloth';
import { acquirePrintTexture } from './clothPrintTexture';
import { weaveTexture } from './clothWeaveTexture';

/** How each fabric catches the light; a scene fabric looks like its base (clothFabrics.fabricLook). */
const FABRIC_LOOK: Record<ClothMaterialName, { roughness: number; clearcoat?: number; sheen?: number }> = {
  jersey: { roughness: 0.95, sheen: 0.3 },
  rib: { roughness: 0.95, sheen: 0.35 },
  spandex: { roughness: 0.45, clearcoat: 0.15, sheen: 0.4 },
  woven: { roughness: 0.85 },
  canvas: { roughness: 1 },
  ripstop: { roughness: 0.35, clearcoat: 0.12, sheen: 0.25 },
  shadeCloth: { roughness: 0.9 },
  denim: { roughness: 0.9 },
  leather: { roughness: 0.45, clearcoat: 0.5 },
  taffeta: { roughness: 0.3, sheen: 0.5 },
  velvet: { roughness: 1, sheen: 1 },
  chiffon: { roughness: 0.6, sheen: 0.35 },
  organza: { roughness: 0.35, sheen: 0.45 },
  tulle: { roughness: 0.7, sheen: 0.2 },
  cottonLawn: { roughness: 0.85 },
  cottonPoplin: { roughness: 0.75, sheen: 0.1 },
  chambray: { roughness: 0.9 },
  linen: { roughness: 0.95 },
  silkCharmeuse: { roughness: 0.2, sheen: 0.8 },
  satin: { roughness: 0.15, clearcoat: 0.2, sheen: 0.7 },
  crepe: { roughness: 0.95, sheen: 0.1 },
  twill: { roughness: 0.9 },
  corduroy: { roughness: 1, sheen: 0.7 },
  woolSuiting: { roughness: 0.8, sheen: 0.15 },
  woolMelton: { roughness: 1, sheen: 0.2 },
  flannel: { roughness: 1, sheen: 0.3 },
  fleece: { roughness: 1, sheen: 0.5 },
  frenchTerry: { roughness: 0.95, sheen: 0.3 },
  ponte: { roughness: 0.8, sheen: 0.2 },
  fusibleWoven: { roughness: 0.8 },
  fusibleKnit: { roughness: 0.9, sheen: 0.2 },
  quilted: { roughness: 0.4, clearcoat: 0.15, sheen: 0.3 },
};

function applyMaterialAlpha(mat: THREE.MeshPhysicalMaterial, alpha: number): void {
  const translucent = alpha < 1;
  const toggled = mat.transparent !== translucent;
  mat.opacity = alpha;
  mat.transparent = translucent;
  mat.depthWrite = !translucent;
  if (toggled) mat.needsUpdate = true;
}

/**
 * A face's material: made once per fabric look (`look`, and `initRgba` for
 * its first colour and opacity), its colour, opacity, print and glow updated
 * in place after.
 */
export function useClothFaceMaterial(look: ClothMaterialName, initRgba: number[], weave: boolean, rgba: number[], pattern: ClothPatternPrint | undefined, selected: boolean, invalidate: () => void): THREE.MeshPhysicalMaterial {
  // The fabric's look: leather and taffeta take a shine, velvet and knits a
  // soft sheen; one matte shading for all made a leather jacket a sweater.
  // Memoized on the look alone so opacity edits update in place without shader teardown/recreation.
  const material = useMemo(() => {
    const l = FABRIC_LOOK[look] ?? FABRIC_LOOK.jersey;
    const initAlpha = initRgba[3] ?? 1;
    const translucent = initAlpha < 1;
    return new THREE.MeshPhysicalMaterial({
      color: new THREE.Color(initRgba[0], initRgba[1], initRgba[2]),
      roughness: l.roughness,
      clearcoat: l.clearcoat ?? 0,
      clearcoatRoughness: 0.35,
      sheen: l.sheen ?? 0,
      sheenRoughness: 0.8,
      sheenColor: new THREE.Color(1, 1, 1),
      side: THREE.FrontSide,
      transparent: translucent,
      opacity: initAlpha,
      depthWrite: !translucent,
      // Its weave, where the piece has a flat pattern to lay it by.
      ...(weave ? { normalMap: weaveTexture(look), normalScale: new THREE.Vector2(0.6, 0.6) } : {}),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [look, weave]);
  useEffect(() => () => material.dispose(), [material]);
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

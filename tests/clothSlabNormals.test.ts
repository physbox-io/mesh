// The cloth slab's normals are written from the middle surface's (top n,
// bottom -n) instead of Three's computeVertexNormals over the whole slab, and
// its bounding sphere is left for whoever asks (a raycast computes it).

import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { clothSlabGeometry, syncClothSlabGeometry } from '../src/components/scene/ClothLayer';
import type { FlexInfo } from '../src/workers/physicsWorkerProtocol';

/** A cols x rows sheet wrapped part way round a cylinder, as a slab the way ClothPiece builds it. */
function curvedSheet(cols: number, rows: number) {
  const N = cols * rows, elems: number[] = [];
  for (let r = 0; r + 1 < rows; r++) for (let c = 0; c + 1 < cols; c++) {
    const a = r * cols + c, b = a + 1, d = a + cols, e = d + 1;
    elems.push(a, b, e, a, e, d);
  }
  const flex = { name: 'p__sheet', vertadr: 0, vertnum: N, elems, rgba: [1, 1, 1, 1], material: 'cotton' } as unknown as FlexInfo;
  const src = new Float64Array(3 * N);
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
    const i = r * cols + c, a = 0.15 * c;
    src[3 * i] = 0.1 * Math.sin(a); src[3 * i + 1] = 0.02 * r; src[3 * i + 2] = 0.1 * Math.cos(a);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(6 * N), 3));
  const seen = new Map<number, number>();
  for (let t = 0; t < elems.length; t += 3) for (let k = 0; k < 3; k++) {
    const p = elems[t + k], q = elems[t + ((k + 1) % 3)], key = p < q ? p * N + q : q * N + p;
    seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  const index = [...elems];
  for (let t = 0; t < elems.length; t += 3) index.push(elems[t] + N, elems[t + 2] + N, elems[t + 1] + N);
  for (let t = 0; t < elems.length; t += 3) for (let k = 0; k < 3; k++) {
    const p = elems[t + k], q = elems[t + ((k + 1) % 3)];
    if ((seen.get(p < q ? p * N + q : q * N + p) ?? 0) === 1) index.push(p, q + N, q, p, p + N, q + N);
  }
  g.setIndex(index);
  return { flex, src, g, N, interior: (i: number) => { const r = Math.floor(i / cols), c = i % cols; return r > 0 && r < rows - 1 && c > 0 && c < cols - 1; } };
}

describe('cloth slab normals', () => {
  it('match what computeVertexNormals gave, without it', () => {
    const { flex, src, g, N, interior } = curvedSheet(12, 8);
    const scratch = { p: new Float32Array(3 * N), n: new Float32Array(3 * N) };
    expect(syncClothSlabGeometry(g, flex, src, [], scratch, 0.0004)).toBe(true);
    const mine = Float32Array.from((g.attributes.normal as THREE.BufferAttribute).array as Float32Array);
    const ref = g.clone();
    ref.deleteAttribute('normal');
    ref.computeVertexNormals();
    const theirs = (ref.attributes.normal as THREE.BufferAttribute).array as Float32Array;
    for (let v = 0; v < 2 * N; v++) {
      const dot = mine[3 * v] * theirs[3 * v] + mine[3 * v + 1] * theirs[3 * v + 1] + mine[3 * v + 2] * theirs[3 * v + 2];
      // Interior: the same; on the edge, Three also weighed in the walls (a thickness tall).
      expect(dot, `vertex ${v}`).toBeGreaterThan(interior(v % N) ? 0.99999 : 0.99);
    }
  });

  it('leaves the bounds to be computed on demand, and a raycast still hits', () => {
    const { flex, src, g, N } = curvedSheet(6, 4);
    const scratch = { p: new Float32Array(3 * N), n: new Float32Array(3 * N) };
    g.computeBoundingSphere();
    syncClothSlabGeometry(g, flex, src, [], scratch, 0.0004);
    expect(g.boundingSphere).toBeNull();
    const mesh = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }));
    const hits = new THREE.Raycaster(new THREE.Vector3(0.05, 0.03, 1), new THREE.Vector3(0, 0, -1)).intersectObject(mesh);
    expect(hits.length).toBeGreaterThan(0);
    expect(g.boundingSphere).not.toBeNull();
  });

  it('produces identical smooth normals on gently curved cloth slabs and skips unchanged frames', () => {
    const { flex, src, N } = curvedSheet(10, 6);
    const g = clothSlabGeometry(flex);
    const scratch = { p: new Float32Array(3 * N), n: new Float32Array(3 * N) };
    expect(syncClothSlabGeometry(g, flex, src, [], scratch, 0.0004)).toBe(true);
    const posVer0 = (g.attributes.position as THREE.BufferAttribute).version;
    const normVer0 = (g.attributes.normal as THREE.BufferAttribute).version;
    // Unchanged frame fast-path returns false and leaves buffer versions untouched.
    expect(syncClothSlabGeometry(g, flex, src, [], scratch, 0.0004)).toBe(false);
    expect((g.attributes.position as THREE.BufferAttribute).version).toBe(posVer0);
    expect((g.attributes.normal as THREE.BufferAttribute).version).toBe(normVer0);
    // Every top-face corner normal matches the smooth vertex normal `scratch.n`, and bottom is `-n`.
    const na = (g.attributes.normal as THREE.BufferAttribute).array as Float32Array;
    const nt = flex.elems.length;
    for (let c = 0; c < nt; c++) {
      const v = flex.elems[c];
      const dot = na[3 * c] * scratch.n[3 * v] + na[3 * c + 1] * scratch.n[3 * v + 1] + na[3 * c + 2] * scratch.n[3 * v + 2];
      expect(dot).toBeGreaterThan(0.99999);
    }
    for (let t = 0; t < nt; t += 3) {
      const a = flex.elems[t], c = flex.elems[t + 2], b = flex.elems[t + 1];
      const verts = [a, c, b];
      for (let k = 0; k < 3; k++) {
        const o = 3 * (nt + t + k), v = verts[k];
        const dot = na[o] * -scratch.n[3 * v] + na[o + 1] * -scratch.n[3 * v + 1] + na[o + 2] * -scratch.n[3 * v + 2];
        expect(dot).toBeGreaterThan(0.99999);
      }
    }
    g.dispose();
  });

  it('splits shading normals cleanly across 120° and 180° sharp creases while keeping gentle 75° wrinkles smooth', () => {
    // 3x2 grid (2 quads = 4 triangles) sharing the middle crease edge (1, 4):
    // Left quad: (0, 1, 4), (0, 4, 3). Right quad: (1, 2, 5), (1, 5, 4).
    const elems = [0, 1, 4, 0, 4, 3, 1, 2, 5, 1, 5, 4];
    const flex = { name: 'p__folded', vertadr: 0, vertnum: 6, elems, rgba: [1, 1, 1, 1], material: 'woven' } as unknown as FlexInfo;
    const g = clothSlabGeometry(flex);
    const scratch = { p: new Float32Array(18), n: new Float32Array(18) };

    // 1. 75° soft wrinkle (e.g. elbow crook): shared crease vertices stay smoothly shaded.
    const a75 = (75 * Math.PI) / 180;
    const src75 = Float64Array.from([
      0, 0, 0,   0.1, 0, 0,   0.1 + 0.1 * Math.cos(a75), 0, 0.1 * Math.sin(a75),
      0, 0.1, 0, 0.1, 0.1, 0, 0.1 + 0.1 * Math.cos(a75), 0.1, 0.1 * Math.sin(a75),
    ]);
    expect(syncClothSlabGeometry(g, flex, src75, [], scratch, 0.0005)).toBe(true);
    let na = (g.attributes.normal as THREE.BufferAttribute).array as Float32Array;
    // Shared edge vertex (corner 1 of left quad vs corner 6 of right quad) shares the smooth averaged normal.
    const dot75 = na[3 * 1] * na[3 * 6] + na[3 * 1 + 1] * na[3 * 6 + 1] + na[3 * 1 + 2] * na[3 * 6 + 2];
    expect(dot75).toBeGreaterThan(0.999);

    // 2. 120° sharp fold: left quad lies in XY plane (+Z normal), right quad folds back 120°.
    const a120 = (120 * Math.PI) / 180;
    const src120 = Float64Array.from([
      0, 0, 0,   0.1, 0, 0,   0.1 + 0.1 * Math.cos(a120), 0, 0.1 * Math.sin(a120),
      0, 0.1, 0, 0.1, 0.1, 0, 0.1 + 0.1 * Math.cos(a120), 0.1, 0.1 * Math.sin(a120),
    ]);
    expect(syncClothSlabGeometry(g, flex, src120, [], scratch, 0.0005)).toBe(true);
    na = (g.attributes.normal as THREE.BufferAttribute).array as Float32Array;
    // Left quad corners (0..5) must have pure +Z normal (0, 0, 1).
    for (let c = 0; c < 6; c++) {
      expect(na[3 * c + 2], `120° left corner ${c} nz`).toBeGreaterThan(0.999);
      expect(Math.abs(na[3 * c]), `120° left corner ${c} nx`).toBeLessThan(1e-4);
    }
    // Right quad corners (6..11) must have pure folded normal (-sin(120°), 0, cos(120°)).
    for (let c = 6; c < 12; c++) {
      expect(na[3 * c], `120° right corner ${c} nx`).toBeCloseTo(-Math.sin(a120), 3);
      expect(na[3 * c + 2], `120° right corner ${c} nz`).toBeCloseTo(Math.cos(a120), 3);
    }

    // 2. 180° fold (lapel/collar/hem roll): right quad folds completely back over the left quad (-Z normal).
    const src180 = Float64Array.from([
      0, 0, 0,   0.1, 0, 0,   0, 0, 0.002,
      0, 0.1, 0, 0.1, 0.1, 0, 0, 0.1, 0.002,
    ]);
    expect(syncClothSlabGeometry(g, flex, src180, [], scratch, 0.0005)).toBe(true);
    na = (g.attributes.normal as THREE.BufferAttribute).array as Float32Array;
    const nt = elems.length;
    // Left quad top face: pure +Z; bottom face: pure -Z.
    for (let c = 0; c < 6; c++) {
      expect(na[3 * c + 2], `180° left top ${c}`).toBeGreaterThan(0.999);
      expect(na[3 * (nt + c) + 2], `180° left bot ${c}`).toBeLessThan(-0.999);
    }
    // Folded-back right quad top face: pure -Z (no cancellation/sideways kink!); bottom face: pure +Z.
    for (let c = 6; c < 12; c++) {
      expect(na[3 * c + 2], `180° right top ${c}`).toBeLessThan(-0.999);
      expect(na[3 * (nt + c) + 2], `180° right bot ${c}`).toBeGreaterThan(0.999);
    }
    g.dispose();
  });
});

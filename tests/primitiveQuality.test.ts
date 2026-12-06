// The palette's shapes, as drawn, exported and booleaned: round to within
// CIRCLE_TOLERANCE at any size, centred on their middle, and shaded right at a
// cone's tip. A report called the primitives substandard: cone, torus and tube
// were 16/24-sided at every size, booleans a flat 32, and the cone's tip lit
// as if flat.
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import type { SceneGeom, SceneNode } from '../src/types/scene';
import {
  CIRCLE_TOLERANCE, circleSegments, generateConeMeshData, generatePyramidMeshData,
  generateTorusMeshData, generateTubeMeshData, normalizeMeshGeomData,
} from '../src/utils/geom';
import { creasedGeometry } from '../src/utils/creasedNormals';
import { primitiveToScad } from '../src/utils/csg';
import { appendBaseGeomTriangles } from '../src/utils/geomSurface';
import { useStore } from '../src/store/useStore';

const sagitta = (r: number, n: number) => r * (1 - Math.cos(Math.PI / n));
const fnOf = (scad: string | null) => Number(/\$fn=(\d+)/.exec(scad ?? '')?.[1]);

function zRange(rv: number[]): [number, number] {
  let lo = Infinity, hi = -Infinity;
  for (let i = 2; i < rv.length; i += 3) { lo = Math.min(lo, rv[i]); hi = Math.max(hi, rv[i]); }
  return [lo, hi];
}

describe('circleSegments', () => {
  it('keeps every facet within tolerance across the sizes it does not clamp', () => {
    for (const r of [0.01, 0.03, 0.05, 0.1, 0.15]) {
      const n = circleSegments(r);
      expect(n % 4).toBe(0);
      expect(sagitta(r, n)).toBeLessThanOrEqual(CIRCLE_TOLERANCE * 1.0001);
    }
  });

  it('clamps small and huge radii', () => {
    expect(circleSegments(0.001)).toBe(32);
    expect(circleSegments(5)).toBe(128);
    expect(circleSegments(0)).toBe(32);
  });
});

describe('palette mesh shapes', () => {
  it('a 100 mm cone, torus and tube are round to 0.05 mm, not 16/24-gons', () => {
    // The palette's own defaults.
    const cone = generateConeMeshData(0.05, 0.1);
    const coneSides = cone.faces.length / 3 / 2;
    expect(sagitta(0.05, coneSides)).toBeLessThanOrEqual(CIRCLE_TOLERANCE * 1.0001);

    const tube = generateTubeMeshData(0.03, 0.05, 0.08);
    const tubeSides = tube.vertices.length / 3 / 4;
    expect(sagitta(0.05, tubeSides)).toBeLessThanOrEqual(CIRCLE_TOLERANCE * 1.0001);

    const R = 0.04, r = 0.012;
    const torus = generateTorusMeshData(R, r);
    const nRad = circleSegments(R + r, 32, 96), nTub = circleSegments(r, 24, 48);
    expect(torus.vertices.length / 3).toBe(nRad * nTub);
    expect(sagitta(R + r, nRad)).toBeLessThanOrEqual(CIRCLE_TOLERANCE * 1.0001);
    expect(sagitta(r, nTub)).toBeLessThanOrEqual(CIRCLE_TOLERANCE * 1.0001);
  });

  it('centres the cone and pyramid on their middle, like every other shape', () => {
    const [cLo, cHi] = zRange(generateConeMeshData(0.05, 0.1).renderVertices);
    expect(cLo).toBeCloseTo(-0.05, 12);
    expect(cHi).toBeCloseTo(0.05, 12);
    const [pLo, pHi] = zRange(generatePyramidMeshData(0.1, 0.1, 0.1).renderVertices);
    expect(pLo).toBeCloseTo(-0.05, 12);
    expect(pHi).toBeCloseTo(0.05, 12);
  });

  it("fans the cone's base from its centre, so no base triangle is a sliver", () => {
    const n = 64;
    const cone = generateConeMeshData(0.05, 0.1, n);
    const v = cone.renderVertices;
    let minAngle = Infinity;
    for (let t = n; t < cone.faces.length / 3; t++) {
      const p = [0, 1, 2].map(k => new THREE.Vector3(v[3 * cone.faces[3 * t + k]], v[3 * cone.faces[3 * t + k] + 1], v[3 * cone.faces[3 * t + k] + 2]));
      for (let k = 0; k < 3; k++) {
        const a = p[(k + 1) % 3].clone().sub(p[k]), b = p[(k + 2) % 3].clone().sub(p[k]);
        minAngle = Math.min(minAngle, a.angleTo(b));
      }
    }
    // A centre fan's thinnest corner is the apex angle 2*pi/n at the centre.
    expect(minAngle).toBeGreaterThan((2 * Math.PI) / n * 0.99);
  });

  it('builds agent shorthands round too when no segment count is given', () => {
    const g = normalizeMeshGeomData({ type: 'tube', outerRadius: 0.1, innerRadius: 0.08, height: 0.1 } as Record<string, unknown>);
    expect((g.vertices as number[]).length / 3 / 4).toBe(circleSegments(0.1));
    const explicit = normalizeMeshGeomData({ type: 'cone', radius: 0.1, height: 0.1, segments: 6 } as Record<string, unknown>);
    expect((explicit.faces as number[]).length / 3).toBe(12);
  });
});

describe("a cone's tip shading", () => {
  it('gives each side its own sloped normal at the tip, not one pointing straight up', () => {
    const r = 0.05, h = 0.1;
    const cone = generateConeMeshData(r, h);
    const { positions, normals, index } = creasedGeometry(cone.renderVertices, cone.faces);
    const sideSlope = Math.atan2(r, h); // the side normal's lean off horizontal
    const expectedUp = Math.sin(sideSlope);
    let tipCorners = 0;
    for (let c = 0; c < index.length; c++) {
      const o = index[c];
      if (Math.abs(positions[3 * o + 2] - h / 2) > 1e-9) continue;
      tipCorners++;
      // Close to the side's own normal, not (0, 0, 1).
      expect(normals[3 * o + 2]).toBeCloseTo(expectedUp, 1);
    }
    expect(tipCorners).toBe(cone.faces.length / 3 / 2);
  });

  it('still smooths a cone side at the rim and keeps the base edge hard', () => {
    const cone = generateConeMeshData(0.05, 0.1, 64);
    const { positions, normals, index } = creasedGeometry(cone.renderVertices, cone.faces);
    // Corners of the side at the rim: horizontal-ish; corners of the base: straight down.
    for (let t = 0; t < cone.faces.length / 3; t++) {
      const isBase = t >= 64;
      for (let k = 0; k < 3; k++) {
        const o = index[3 * t + k];
        if (Math.abs(positions[3 * o + 2] + 0.05) > 1e-9) continue;
        if (isBase) expect(normals[3 * o + 2]).toBeCloseTo(-1, 6);
        else expect(normals[3 * o + 2]).toBeGreaterThan(0.3);
      }
    }
  });
});

describe('boolean facets', () => {
  it('follows the radius when the body sets no csgFn', () => {
    expect(fnOf(primitiveToScad({ name: 's', type: 'sphere', size: [0.05] } as SceneGeom))).toBe(circleSegments(0.05, 32, 64));
    expect(fnOf(primitiveToScad({ name: 's', type: 'sphere', size: [0.002] } as SceneGeom))).toBe(32);
    expect(fnOf(primitiveToScad({ name: 'c', type: 'cylinder', size: [0.05, 0.01] } as SceneGeom))).toBe(circleSegments(0.05, 32, 96));
    expect(fnOf(primitiveToScad({ name: 'p', type: 'capsule', size: [0.05, 0.05] } as SceneGeom))).toBe(circleSegments(0.05, 32, 64));
    expect(fnOf(primitiveToScad({ name: 'e', type: 'ellipsoid', size: [0.01, 0.05, 0.01] } as SceneGeom))).toBe(circleSegments(0.05, 32, 64));
  });

  it("lets a geom's facets, then the body's csgFn, override it", () => {
    expect(fnOf(primitiveToScad({ name: 's', type: 'sphere', size: [0.05], facets: 12 } as SceneGeom, 40))).toBe(12);
    expect(fnOf(primitiveToScad({ name: 's', type: 'sphere', size: [0.05] } as SceneGeom, 40))).toBe(40);
  });
});

describe('exported primitives', () => {
  it('tessellates a big cylinder finely enough for a print', () => {
    const out: number[] = [];
    const r = 0.1;
    expect(appendBaseGeomTriangles({ name: 'c', type: 'cylinder', size: [r, 0.02] } as SceneGeom, undefined, new THREE.Matrix4(), out)).toBe(true);
    // The worst point of a side facet is mid-chord: its distance from the axis.
    let minMid = Infinity;
    for (let i = 0; i < out.length; i += 9) {
      for (let k = 0; k < 3; k++) {
        const a = 3 * k, b = 3 * ((k + 1) % 3);
        const ra = Math.hypot(out[i + a], out[i + a + 1]), rb = Math.hypot(out[i + b], out[i + b + 1]);
        if (Math.abs(ra - r) > 1e-9 || Math.abs(rb - r) > 1e-9) continue;
        if (Math.hypot(out[i + a] - out[i + b], out[i + a + 1] - out[i + b + 1]) < 1e-9) continue;
        minMid = Math.min(minMid, Math.hypot((out[i + a] + out[i + b]) / 2, (out[i + a + 1] + out[i + b + 1]) / 2));
      }
    }
    expect(r - minMid).toBeLessThanOrEqual(CIRCLE_TOLERANCE * 1.0001);
  });
});

describe('resizing a cone saved base-down', () => {
  it('keeps it where it stood, then grows about its middle', () => {
    const r = 0.05, h = 0.1;
    const centred = generateConeMeshData(r, h, 16);
    const legacy: SceneGeom = {
      name: 'c_mesh', type: 'mesh', size: [1], dynamic: true, faces: centred.faces,
      vertices: centred.vertices.map((v, i) => (i % 3 === 1 ? v + h / 2 : v)),
      renderVertices: centred.renderVertices.map((v, i) => (i % 3 === 2 ? v + h / 2 : v)),
    };
    const node: SceneNode = {
      id: 'c', name: 'c', type: 'body', pos: [0, 0, 0], isCone: true, radius: r, height: h,
      joints: [], geoms: [legacy], children: [],
    } as SceneNode;
    useStore.setState({ sceneGraph: { nodes: [node] } });
    useStore.getState().updateConeParams('c', { radius: r });
    const g = useStore.getState().sceneGraph.nodes[0].geoms[0];
    expect(g.pos?.[2]).toBeCloseTo(h / 2, 9);
    const [lo, hi] = zRange(g.renderVertices!);
    expect(lo + g.pos![2]).toBeCloseTo(0, 9);
    expect(hi + g.pos![2]).toBeCloseTo(h, 9);

    // Centred now: the next resize moves nothing more.
    useStore.getState().updateConeParams('c', { height: 0.2 });
    const g2 = useStore.getState().sceneGraph.nodes[0].geoms[0];
    expect(g2.pos?.[2]).toBeCloseTo(h / 2, 9);
  });
});

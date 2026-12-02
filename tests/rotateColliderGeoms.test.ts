import { describe, it, expect } from 'vitest';
import { rotateMeshGeomsAbsolute } from '../src/store/meshGeomTransforms';
import { collidersAreStale, collisionHashOf } from '../src/utils/convexDecomposition';
import type { SceneGeom, SceneNode } from '../src/types/scene';

function makeBoxMesh(cx: number, cy: number, cz: number, hx: number, hy: number, hz: number) {
  // 8 corners in Z-up around (cx, cy, cz)
  const renderVertices = [
    cx - hx, cy - hy, cz - hz,
    cx + hx, cy - hy, cz - hz,
    cx + hx, cy + hy, cz - hz,
    cx - hx, cy + hy, cz - hz,
    cx - hx, cy - hy, cz + hz,
    cx + hx, cy - hy, cz + hz,
    cx + hx, cy + hy, cz + hz,
    cx - hx, cy + hy, cz + hz,
  ];
  // Y-up: (x, z, -y)
  const vertices: number[] = [];
  for (let i = 0; i < renderVertices.length; i += 3) {
    vertices.push(renderVertices[i], renderVertices[i + 2], -renderVertices[i + 1]);
  }
  const faces = [
    0, 2, 1, 0, 3, 2,
    4, 5, 6, 4, 6, 7,
    0, 1, 5, 0, 5, 4,
    2, 3, 7, 2, 7, 6,
    0, 4, 7, 0, 7, 3,
    1, 2, 6, 1, 6, 5,
  ];
  return { vertices, renderVertices, faces };
}

function makeDecomposedDish(): SceneNode {
  const dish = makeBoxMesh(0, 0, 0, 0.04, 0.03, 0.01);
  // Two convex collider pieces offset along ±Y (centroid in pos, local verts at origin)
  const pieceA = makeBoxMesh(0, 0, 0, 0.04, 0.015, 0.01);
  const pieceB = makeBoxMesh(0, 0, 0, 0.04, 0.015, 0.01);

  const geoms: SceneGeom[] = [
    {
      name: 'soap_dish_mesh',
      type: 'mesh',
      size: [1],
      dynamic: true,
      vertices: dish.vertices,
      renderVertices: dish.renderVertices,
      faces: dish.faces,
    },
    {
      name: 'soap_dish_csg_col0',
      type: 'mesh',
      size: [1],
      pos: [0, 0.015, 0],
      vertices: pieceA.vertices,
      faces: pieceA.faces,
      role: 'collision',
      csgDerived: 'collider',
      colliderOf: 'soap_dish_mesh',
    },
    {
      name: 'soap_dish_csg_col1',
      type: 'mesh',
      size: [1],
      pos: [0, -0.015, 0],
      vertices: pieceB.vertices,
      faces: pieceB.faces,
      role: 'collision',
      csgDerived: 'collider',
      colliderOf: 'soap_dish_mesh',
    },
  ];

  const node: SceneNode = {
    id: 'soap_dish',
    name: 'soap_dish',
    type: 'body',
    pos: [0, 0, 0.08],
    joints: [{ name: 'soap_dish_joint', type: 'free' }],
    geoms,
    collisionDecomposed: true,
    children: [],
  };
  node.collisionHash = collisionHashOf(node);
  return node;
}

function worldColliderZExtents(node: SceneNode): { minZ: number; maxZ: number } {
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const g of node.geoms) {
    if (g.csgDerived !== 'collider' || !g.vertices) continue;
    const [px, py, pz] = g.pos ?? [0, 0, 0];
    void px;
    void py;
    for (let i = 0; i < g.vertices.length; i += 3) {
      // Y-up vertex -> Z-up z is v.y
      const z = pz + g.vertices[i + 1];
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
  }
  return { minZ, maxZ };
}

function renderZExtents(node: SceneNode): { minZ: number; maxZ: number } {
  const mesh = node.geoms.find((g) => !g.csgDerived)!;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < mesh.renderVertices!.length; i += 3) {
    const z = mesh.renderVertices![i + 2];
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  return { minZ, maxZ };
}

describe('rotateMeshGeomsAbsolute with convex collider pieces', () => {
  it('rotates collider piece centroids (pos) and vertices in lockstep with the source mesh and preserves collisionHash', () => {
    const node = makeDecomposedDish();
    expect(collidersAreStale(node)).toBe(false);

    rotateMeshGeomsAbsolute(node, [49, 0, 0], true, [0, 0, 0]);

    // Collider piece centroids must rotate around X by +49°: (0, ±0.015, 0) -> (0, ±0.015*cos49, ±0.015*sin49)
    const rad = (49 * Math.PI) / 180;
    const col0 = node.geoms.find((g) => g.name === 'soap_dish_csg_col0')!;
    const col1 = node.geoms.find((g) => g.name === 'soap_dish_csg_col1')!;
    expect(col0.pos![0]).toBeCloseTo(0, 6);
    expect(col0.pos![1]).toBeCloseTo(0.015 * Math.cos(rad), 6);
    expect(col0.pos![2]).toBeCloseTo(0.015 * Math.sin(rad), 6);
    expect(col1.pos![1]).toBeCloseTo(-0.015 * Math.cos(rad), 6);
    expect(col1.pos![2]).toBeCloseTo(-0.015 * Math.sin(rad), 6);

    // Combined collider Z extents must match the visual mesh's Z extents
    const meshZ = renderZExtents(node);
    const colZ = worldColliderZExtents(node);
    expect(colZ.minZ).toBeCloseTo(meshZ.minZ, 5);
    expect(colZ.maxZ).toBeCloseTo(meshZ.maxZ, 5);

    // Rigid rotation of valid convex pieces does not make them stale
    expect(collidersAreStale(node)).toBe(false);

    // Rotating back to [0, 0, 0] restores exact unrotated positions
    rotateMeshGeomsAbsolute(node, [0, 0, 0], true, [49, 0, 0]);
    expect(col0.pos![1]).toBeCloseTo(0.015, 6);
    expect(col0.pos![2]).toBeCloseTo(0, 6);
    expect(collidersAreStale(node)).toBe(false);
  });

  it('does not double-rotate colliders that were generated after a prior rotation', () => {
    const node = makeDecomposedDish();
    // Simulate: rotate to 30° first, then colliders arrive freshly built at 30° (no basePos/baseVertices)
    rotateMeshGeomsAbsolute(node, [30, 0, 0], true, [0, 0, 0]);
    for (const g of node.geoms) {
      if (g.csgDerived === 'collider') {
        delete g.basePos;
        delete g.baseVertices;
        delete g.baseRenderVertices;
      }
    }

    // Now rotate from 30° to 49°
    rotateMeshGeomsAbsolute(node, [49, 0, 0], true, [30, 0, 0]);

    const rad = (49 * Math.PI) / 180;
    const col0 = node.geoms.find((g) => g.name === 'soap_dish_csg_col0')!;
    expect(col0.pos![1]).toBeCloseTo(0.015 * Math.cos(rad), 6);
    expect(col0.pos![2]).toBeCloseTo(0.015 * Math.sin(rad), 6);

    const meshZ = renderZExtents(node);
    const colZ = worldColliderZExtents(node);
    expect(colZ.minZ).toBeCloseTo(meshZ.minZ, 5);
    expect(colZ.maxZ).toBeCloseTo(meshZ.maxZ, 5);
  });
});

import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { buildTracedScene, collectBodies } from '../src/components/scene/PathTracedView';
import { createSculptMesh, recomputeNormals } from '../src/utils/sculptMesh';
import { computeVertexNormals } from '../src/utils/vertexPaint';

describe('Render-mode sculpt crease background-leak fix', () => {
  it('traces opaque FrontSide scene bodies as DoubleSide without mutating live materials, while keeping tracedScenery and translucent bodies FrontSide', () => {
    const liveScene = new THREE.Scene();

    const sculptGeo = new THREE.BoxGeometry(0.1, 0.1, 0.1);
    const sculptMat = new THREE.MeshStandardMaterial({
      color: new THREE.Color(0.2, 0.23, 0.27),
      roughness: 0.5,
      metalness: 0.02,
      side: THREE.FrontSide,
    });
    const sculptMesh = new THREE.Mesh(sculptGeo, sculptMat);
    sculptMesh.castShadow = true;
    liveScene.add(sculptMesh);

    const wallGeo = new THREE.PlaneGeometry(4, 2);
    const wallMat = new THREE.MeshStandardMaterial({
      color: new THREE.Color(0.7, 0.7, 0.7),
      side: THREE.FrontSide,
    });
    const sceneryWall = new THREE.Mesh(wallGeo, wallMat);
    sceneryWall.userData = { tracedScenery: true };
    liveScene.add(sceneryWall);

    const glassGeo = new THREE.BoxGeometry(0.05, 0.05, 0.05);
    const glassMat = new THREE.MeshStandardMaterial({
      color: new THREE.Color(0.9, 0.95, 1.0),
      transparent: true,
      opacity: 0.3,
      side: THREE.FrontSide,
    });
    const glassMesh = new THREE.Mesh(glassGeo, glassMat);
    glassMesh.castShadow = true;
    liveScene.add(glassMesh);

    liveScene.updateMatrixWorld(true);
    const bodies = collectBodies(liveScene);
    expect(bodies).toHaveLength(3);

    const floor = new THREE.Mesh(new THREE.PlaneGeometry(40, 40), new THREE.MeshStandardMaterial());
    const ownedMaterials: THREE.Material[] = [];
    const ownedTextures: THREE.Texture[] = [];
    const ownedGeometries: THREE.BufferGeometry[] = [];

    const traced = buildTracedScene(
      liveScene,
      bodies,
      floor,
      '#f8fafc',
      'studio',
      ownedMaterials,
      ownedTextures,
      ownedGeometries,
    );

    const tracedMeshes = traced.children.filter((o): o is THREE.Mesh => (o as THREE.Mesh).isMesh && o !== floor);
    expect(tracedMeshes).toHaveLength(3);

    const [tracedSculpt, tracedWall, tracedGlass] = tracedMeshes;
    const tracedSculptMat = tracedSculpt.material as THREE.MeshStandardMaterial;
    const tracedWallMat = tracedWall.material as THREE.MeshStandardMaterial;
    const tracedGlassMat = tracedGlass.material as THREE.MeshStandardMaterial;

    // Opaque sculpt body is promoted to DoubleSide on an owned clone; live material stays FrontSide.
    expect(tracedSculptMat).not.toBe(sculptMat);
    expect(tracedSculptMat.side).toBe(THREE.DoubleSide);
    expect(sculptMat.side).toBe(THREE.FrontSide);
    expect(ownedMaterials).toContain(tracedSculptMat);

    // Single-sided scenery wall keeps FrontSide so rear cameras still see through it.
    expect(tracedWallMat.side).toBe(THREE.FrontSide);

    // Translucent/transmissive glass keeps FrontSide.
    expect(tracedGlassMat.side).toBe(THREE.FrontSide);

    for (const m of ownedMaterials) m.dispose();
    for (const t of ownedTextures) t.dispose();
    for (const g of ownedGeometries) g.dispose();
    sculptGeo.dispose();
    sculptMat.dispose();
    wallGeo.dispose();
    wallMat.dispose();
    glassGeo.dispose();
    glassMat.dispose();
    floor.geometry.dispose();
    (floor.material as THREE.Material).dispose();
  });

  it('produces unit-length finite normals on 180-degree folded crease vertices whose face areas cancel', () => {
    // Two identical triangles with opposite winding (exact 180-degree fold): accumulated cross product is (0, 0, 0).
    const positions = new Float32Array([
      0, 0, 0,
      1, 0, 0,
      0, 1, 0,
    ]);
    const faces = new Uint32Array([
      0, 1, 2,
      0, 2, 1,
    ]);

    const sculpt = createSculptMesh(positions.slice(), faces.slice());
    recomputeNormals(sculpt);
    for (let i = 0; i < sculpt.vertexCount; i++) {
      const len = Math.hypot(sculpt.normals[i * 3], sculpt.normals[i * 3 + 1], sculpt.normals[i * 3 + 2]);
      expect(Number.isFinite(len)).toBe(true);
      expect(len).toBeCloseTo(1, 6);
    }

    const paintNormals = computeVertexNormals(positions, faces);
    for (let i = 0; i < 3; i++) {
      const len = Math.hypot(paintNormals[i * 3], paintNormals[i * 3 + 1], paintNormals[i * 3 + 2]);
      expect(Number.isFinite(len)).toBe(true);
      expect(len).toBeCloseTo(1, 6);
    }
  });
});

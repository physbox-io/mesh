import { describe, expect, it } from 'vitest';
import type { SceneGeom, SceneNode } from '../src/types/scene';
import { collisionHashOf } from '../src/utils/convexDecomposition';
import { collisionReport, summarizeNode } from '../src/utils/sceneSummary';
import { shouldWaitForColliders } from '../src/hooks/mcp/settleScene';
import { cupMesh, zupToYupFlat } from './helpers/meshes';

const HOLES_WARNING =
  'This mesh has holes in it, so its inside cannot be told from its outside — it collides as its convex hull, and any hollow in it is solid. Close the mesh to decompose it.';
const WINDING_WARNING =
  'This mesh has triangles facing both ways, so its inside cannot be told from its outside — it collides as its convex hull. Fix the winding to decompose it.';

function makeMeshNode(opts: {
  id: string;
  dynamic?: boolean;
  withDecimatedProxy?: boolean;
  openAuthoredMesh?: boolean;
  collisionWarning?: string;
  collision?: SceneNode['collision'];
  deformMaterial?: SceneNode['deformMaterial'];
  rgba?: number[];
  roughness?: number;
  metalness?: number;
}): SceneNode {
  const m = cupMesh({ outerR: 0.05, innerR: 0.045, height: 0.04, baseThickness: 0.004 });
  const authoredFaces = opts.openAuthoredMesh ? m.faces.slice(0, m.faces.length - 6) : m.faces;
  // Simulate a decimated collider proxy with fewer faces and a missing triangle (open edges).
  const proxyFaces = m.faces.slice(0, Math.max(9, m.faces.length - 12));
  const geom: SceneGeom = {
    name: `${opts.id}_mesh`,
    type: 'mesh',
    size: [1],
    renderVertices: m.verts,
    vertices: zupToYupFlat(m.verts),
    faces: authoredFaces,
    dynamic: opts.dynamic ?? false,
    ...(opts.rgba ? { rgba: opts.rgba } : {}),
    ...(opts.roughness !== undefined ? { roughness: opts.roughness } : {}),
    ...(opts.metalness !== undefined ? { metalness: opts.metalness } : {}),
    ...(opts.withDecimatedProxy
      ? {
          colliderVertices: m.verts,
          colliderFaces: proxyFaces,
          denseColliderOf: 'fp_951k_watertight',
        }
      : {}),
  };
  const node: SceneNode = {
    id: opts.id,
    name: opts.id,
    type: 'body',
    pos: [0, 0, 0],
    joints: opts.dynamic ? [{ name: `${opts.id}_free`, type: 'free' }] : [],
    geoms: [geom],
    children: [],
    ...(opts.collision ? { collision: opts.collision } : {}),
    ...(opts.deformMaterial ? { deformMaterial: opts.deformMaterial } : {}),
    ...(opts.collisionWarning ? { collisionWarning: opts.collisionWarning } : {}),
  };
  // Stamp collisionHash so collidersAreStale(node) is false (decomposition already settled as hull).
  node.collisionHash = collisionHashOf(node);
  node.collisionSolidity = 0.35;
  return node;
}

describe('decimated collider watertightness warning', () => {
  it('clarifies (instead of claiming authored mesh has holes) when authored mesh is watertight and only the decimated proxy has holes', () => {
    const node = makeMeshNode({
      id: 'dense_dynamic_cup',
      dynamic: true,
      withDecimatedProxy: true,
      collisionWarning: HOLES_WARNING,
    });

    const report = collisionReport(node, { sceneHasMovable: true });
    expect(report.collisionWarning).toBeDefined();
    expect(String(report.collisionWarning)).toMatch(/authored mesh is watertight/i);
    expect(String(report.collisionWarning)).toMatch(/simplified physics collider proxy/i);
    expect(String(report.collisionWarning)).not.toMatch(/This mesh has holes in it/i);
  });

  it('omits the alarming holes warning on static-only display parts when authored mesh is watertight', () => {
    const node = makeMeshNode({
      id: 'dense_static_statue',
      dynamic: false,
      withDecimatedProxy: true,
      collisionWarning: HOLES_WARNING,
    });

    const report = collisionReport(node, { sceneHasMovable: false });
    expect(report.collisionWarning).toBeUndefined();

    const summary = summarizeNode(node, { model: null, sceneHasMovable: false });
    expect(summary.collisionWarning).toBeUndefined();
    const geoms = summary.geoms as Array<{ watertight?: unknown }>;
    expect(geoms[0]?.watertight).toBe(true);
  });

  it('clarifies the warning in summarizeNode when a static watertight proxy part sits in a scene with movable bodies', () => {
    const node = makeMeshNode({
      id: 'dense_static_bowl',
      dynamic: false,
      withDecimatedProxy: true,
      collisionWarning: WINDING_WARNING,
    });

    const summary = summarizeNode(node, { model: null, sceneHasMovable: true });
    expect(String(summary.collisionWarning)).toMatch(/authored mesh is watertight/i);
    expect(String(summary.collisionWarning)).not.toMatch(/triangles facing both ways/i);
  });

  it('preserves the holes warning when the authored mesh itself genuinely has holes', () => {
    const openProxyNode = makeMeshNode({
      id: 'genuinely_open_dense',
      dynamic: true,
      withDecimatedProxy: true,
      openAuthoredMesh: true,
      collisionWarning: HOLES_WARNING,
    });
    expect(collisionReport(openProxyNode, { sceneHasMovable: true }).collisionWarning).toBe(HOLES_WARNING);

    const openNonProxyNode = makeMeshNode({
      id: 'genuinely_open_plain',
      dynamic: true,
      withDecimatedProxy: false,
      openAuthoredMesh: true,
      collisionWarning: HOLES_WARNING,
    });
    expect(collisionReport(openNonProxyNode, { sceneHasMovable: true }).collisionWarning).toBe(HOLES_WARNING);
  });
});

describe('shouldWaitForColliders in settleScene', () => {
  const dynamicBall: SceneNode = {
    id: 'ball',
    name: 'ball',
    type: 'body',
    pos: [0, 0, 0.2],
    joints: [{ name: 'ball_free', type: 'free' }],
    geoms: [{ name: 'ball_g', type: 'sphere', size: [0.02] }],
    children: [],
  };

  it('returns false when waitForColliders is explicitly false', () => {
    expect(shouldWaitForColliders([], [dynamicBall], { waitForColliders: false })).toBe(false);
  });

  it('returns false for static-only scenes unless a body forces collision="decompose"', () => {
    const staticMesh = makeMeshNode({ id: 'statue', dynamic: false });
    expect(shouldWaitForColliders([], [staticMesh], { waitForColliders: true, freshStart: true })).toBe(false);

    const forcedStatic = makeMeshNode({ id: 'statue_forced', dynamic: false, collision: 'decompose' });
    expect(shouldWaitForColliders([], [forcedStatic], { waitForColliders: true, freshStart: true })).toBe(true);
  });

  it('returns false for material-only updates (deformMaterial, roughness, metalness, rgba) on a static mesh even when a movable body is in the scene', () => {
    const prevStatic = makeMeshNode({
      id: 'static_highpoly',
      dynamic: false,
      deformMaterial: 'stone',
      rgba: [0.6, 0.6, 0.6, 1],
      roughness: 0.8,
      metalness: 0.0,
    });
    const nextStatic = makeMeshNode({
      id: 'static_highpoly',
      dynamic: false,
      deformMaterial: 'steel',
      rgba: [0.2, 0.4, 0.8, 1],
      roughness: 0.25,
      metalness: 0.9,
    });

    expect(
      shouldWaitForColliders([prevStatic, dynamicBall], [nextStatic, dynamicBall], {
        waitForColliders: true,
        freshStart: false,
      }),
    ).toBe(false);
  });

  it('returns true when geometry, collision mode, or dynamic flag changes, or on freshStart with movable bodies', () => {
    const prevStatic = makeMeshNode({ id: 'static_highpoly', dynamic: false });

    // Geometry change (openAuthoredMesh alters faces/checksum)
    const geomChanged = makeMeshNode({ id: 'static_highpoly', dynamic: false, openAuthoredMesh: true });
    expect(
      shouldWaitForColliders([prevStatic, dynamicBall], [geomChanged, dynamicBall], {
        waitForColliders: true,
        freshStart: false,
      }),
    ).toBe(true);

    // Collision mode change
    const modeChanged = makeMeshNode({ id: 'static_highpoly', dynamic: false, collision: 'decompose' });
    expect(
      shouldWaitForColliders([prevStatic, dynamicBall], [modeChanged, dynamicBall], {
        waitForColliders: true,
        freshStart: false,
      }),
    ).toBe(true);

    // Switching static -> dynamic
    const nowDynamic = makeMeshNode({ id: 'static_highpoly', dynamic: true });
    expect(
      shouldWaitForColliders([prevStatic, dynamicBall], [nowDynamic, dynamicBall], {
        waitForColliders: true,
        freshStart: false,
      }),
    ).toBe(true);

    // Pending declarative ops (e.g. cuts/roundEdges)
    expect(
      shouldWaitForColliders([prevStatic, dynamicBall], [prevStatic, dynamicBall], {
        waitForColliders: true,
        freshStart: false,
        hasPendingOps: true,
      }),
    ).toBe(true);

    // Fresh start with a movable body
    expect(
      shouldWaitForColliders([prevStatic, dynamicBall], [prevStatic, dynamicBall], {
        waitForColliders: true,
        freshStart: true,
      }),
    ).toBe(true);
  });
});

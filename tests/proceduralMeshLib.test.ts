import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import {
  colorVertices,
  extrudePolygon,
  extrudeRing,
  finalizeProceduralMesh,
  loftSpline,
  mergeMeshes,
  revolveProfile,
  sdBox,
  sdCapsule,
  sdCone,
  sdCylinder,
  sdEllipsoid,
  sdfToMesh,
  sdSphere,
  sdTaperedCapsule,
  sdTorus,
  smax,
  smin,
  ssub,
  transformMesh,
} from '../src/utils/proceduralMeshLib';
import { normalizeCustomSvg, svgToDataUrl } from '../src/utils/customSvgPattern';
import {
  runProceduralMeshScript,
  setProceduralWorkerFactory,
  type ProceduralWorkerLike,
} from '../src/utils/proceduralMeshClient';
import { analyzeMesh } from '../src/utils/meshIntegrity';
import { exportSheetUnfold } from '../src/utils/sheetUnfoldExporter';
import type { SceneGraph } from '../src/types/scene';

describe('proceduralMeshLib', () => {
  it('generates a watertight, outward-wound organic SDF mesh with smin fillets and vertex colors', () => {
    const raw = sdfToMesh(
      (x, y, z) => {
        const body = sdSphere(x, y, z, 0, 0, 15, 14);
        const head = sdSphere(x, y, z, 16, 0, 20, 9);
        const tail = sdCapsule(x, y, z, -10, 0, 12, -26, 0, 14, 4);
        return smin(smin(body, head, 6), tail, 5);
      },
      { min: [-32, -18, -2], max: [28, 18, 32], resolutionMm: 2.5, smoothPasses: 2 },
    );

    const colored = colorVertices(raw, (_x, _y, z, _nx, _ny, nz) => {
      // Countershading: dark blue dorsal (+Z), pale silver belly (-Z)
      const dorsal = nz > 0 ? 1 : 0;
      const t = Math.max(0, Math.min(1, (z - 5) / 20));
      return [
        Math.round(220 - 170 * t * dorsal),
        Math.round(230 - 150 * t * dorsal),
        Math.round(240 - 110 * t * dorsal),
      ];
    });

    const fin = finalizeProceduralMesh(colored);
    expect(fin.stats.watertight).toBe(true);
    expect(fin.stats.signedVolumeMm3).toBeGreaterThan(5000);
    expect(fin.stats.faceCount).toBeGreaterThan(500);
    expect(fin.paint).toBeDefined();
    expect(fin.paint!.idx.length).toBe(fin.stats.vertCount);
    expect(fin.paint!.res).toEqual([]);

    const integrity = analyzeMesh(fin.renderVertices, fin.faces);
    expect(integrity).not.toBeNull();
    expect(integrity!.boundaryEdges).toBe(0);
    expect(integrity!.nonManifoldEdges).toBe(0);
    expect(integrity!.volume).toBeGreaterThan(0);
  });

  it('generates a watertight horizon-stabilized coiled spline loft with flat CNC base', () => {
    const points: [number, number, number][] = [];
    for (let i = 0; i <= 16; i++) {
      const t = i / 16;
      const ang = t * Math.PI * 1.75;
      const r = 30 - t * 14;
      points.push([Math.cos(ang) * r, Math.sin(ang) * r, 6 + t * 18]);
    }
    const mesh = loftSpline({
      points,
      radii: points.map((_, i) => 5.5 - (i / points.length) * 3.5),
      segments: 48,
      radialSegments: 16,
      frame: 'horizon',
      flattenBaseZ: 0,
      capEnds: true,
    });

    const fin = finalizeProceduralMesh(mesh);
    expect(fin.stats.watertight).toBe(true);
    expect(fin.stats.signedVolumeMm3).toBeGreaterThan(1000);
    expect(fin.stats.boundingBoxMm.min[2]).toBeGreaterThanOrEqual(-1e-6);

    const integrity = analyzeMesh(fin.renderVertices, fin.faces);
    expect(integrity!.boundaryEdges).toBe(0);
    expect(integrity!.nonManifoldEdges).toBe(0);
    expect(integrity!.volume).toBeGreaterThan(0);
  });

  it('supports radial displace callback on loftSpline for 3D scales/ribs while staying watertight', () => {
    const pts: [number, number, number][] = [
      [0, 0, 0],
      [0, 0, 30],
      [20, 0, 60],
    ];
    const base = finalizeProceduralMesh(
      loftSpline({ points: pts, radii: 10, segments: 48, radialSegments: 32, capEnds: true }),
    );
    const scaled = finalizeProceduralMesh(
      loftSpline({
        points: pts,
        radii: 10,
        segments: 48,
        radialSegments: 32,
        capEnds: true,
        displace: (t, theta, _r) => 1.5 * Math.pow(Math.max(0, Math.sin(t * Math.PI * 16) * Math.cos(theta * 8)), 2),
      }),
    );
    expect(scaled.stats.watertight).toBe(true);
    expect(scaled.stats.signedVolumeMm3).toBeGreaterThan(base.stats.signedVolumeMm3);

    const integrity = analyzeMesh(scaled.renderVertices, scaled.faces);
    expect(integrity!.boundaryEdges).toBe(0);
    expect(integrity!.nonManifoldEdges).toBe(0);
    expect(integrity!.volume).toBeGreaterThan(0);
  });

  it('revolves 2D [r, z] profiles into watertight meshes with twist, displacement, poles, and closed loops', () => {
    // 1. Fluted solid tamper/vase with open ends (auto-capped), twist, and sinusoidal flute displacement
    const flutedProfile: [number, number][] = [];
    for (let i = 0; i <= 20; i++) {
      const u = i / 20;
      const z = u * 80;
      const r = 24 + 8 * Math.sin(u * Math.PI);
      flutedProfile.push([r, z]);
    }
    const fluted = finalizeProceduralMesh(
      revolveProfile({
        profile: flutedProfile,
        segments: 64,
        twistDeg: 45,
        displace: (z, theta, _r) => (z > 5 && z < 75 ? 1.8 * Math.sin(12 * theta) : 0),
      }),
    );
    expect(fluted.stats.watertight).toBe(true);
    expect(fluted.stats.signedVolumeMm3).toBeGreaterThan(100_000);
    // Max X should exceed max base radius (32 mm) by ~1.8 mm due to flute displacement
    expect(fluted.stats.boundingBoxMm.max[0]).toBeGreaterThan(33);
    const flutedInt = analyzeMesh(fluted.renderVertices, fluted.faces);
    expect(flutedInt!.boundaryEdges).toBe(0);
    expect(flutedInt!.nonManifoldEdges).toBe(0);

    // 2. Hollow planter profile starting and ending on the Z axis (r = 0 poles)
    const planterProfile: [number, number][] = [
      [0, 0],
      [30, 0],
      [38, 70],
      [34, 70],
      [27, 6],
      [0, 6],
    ];
    const planter = finalizeProceduralMesh(
      revolveProfile({ profile: planterProfile, segments: 48 }),
    );
    expect(planter.stats.watertight).toBe(true);
    expect(planter.stats.signedVolumeMm3).toBeGreaterThan(40_000);
    const planterInt = analyzeMesh(planter.renderVertices, planter.faces);
    expect(planterInt!.boundaryEdges).toBe(0);
    expect(planterInt!.nonManifoldEdges).toBe(0);

    // 3. Explicit closed profile loop (ring cross-section)
    const torusLoop: [number, number][] = [
      [25, 0],
      [30, 5],
      [25, 10],
      [20, 5],
      [25, 0],
    ];
    const torus = finalizeProceduralMesh(
      revolveProfile({ profile: torusLoop, segments: 32 }),
    );
    expect(torus.stats.watertight).toBe(true);
    expect(torus.stats.signedVolumeMm3).toBeGreaterThan(5000);
  });

  it('extrudes concave 2D polygons and rings cleanly and unfolds with 0 mm deviation', () => {
    // Concave L-shaped polygon (mm)
    const lShape: [number, number][] = [
      [0, 0],
      [60, 0],
      [60, 20],
      [20, 20],
      [20, 50],
      [0, 50],
    ];
    const prism = finalizeProceduralMesh(extrudePolygon(lShape, 30, { z0: 0 }));
    expect(prism.stats.watertight).toBe(true);
    // Exact area = 60*20 + 20*30 = 1800 mm², height = 30 mm -> volume = 54,000 mm³
    expect(prism.stats.signedVolumeMm3).toBeCloseTo(54_000, 0);
    expect(prism.stats.boundingBoxMm.size[0]).toBeCloseTo(60, 4);
    expect(prism.stats.boundingBoxMm.size[1]).toBeCloseTo(50, 4);
    expect(prism.stats.boundingBoxMm.size[2]).toBeCloseTo(30, 4);

    // Verify unfoldable via exportSheetUnfold with 0 mm distortion
    const scene: SceneGraph = {
      nodes: [
        {
          id: 'l_prism',
          name: 'L Prism',
          pos: [0, 0, 0],
          geoms: [
            {
              name: 'l_prism_geom',
              type: 'mesh',
              size: [1],
              vertices: prism.vertices,
              renderVertices: prism.renderVertices,
              faces: prism.faces,
              dynamic: true,
            },
          ],
          joints: [{ name: 'l_prism_free', type: 'free' }],
          children: [],
        },
      ],
    };
    const unfold = exportSheetUnfold(scene, { mode: 'papercraft', sheetWidthMm: 400, sheetHeightMm: 400 });
    expect(unfold.success).toBe(true);
    expect(unfold.totalFaces).toBeGreaterThan(0);
    expect(unfold.distortion?.maxEdgeErrorMm ?? 0).toBeLessThan(1e-3);

    // Also test ring with inner hole + duplicate closing vertex deduplication
    const ring = finalizeProceduralMesh(extrudeRing(25, 12, 10, 32));
    expect(ring.stats.watertight).toBe(true);
    const expectedVol = Math.PI * (25 * 25 - 12 * 12) * 10;
    expect(ring.stats.signedVolumeMm3).toBeGreaterThan(expectedVol * 0.97);
    expect(ring.stats.signedVolumeMm3).toBeLessThan(expectedVol * 1.03);

    const closedDup: [number, number][] = [[0, 0], [20, 0], [20, 20], [0, 20], [0, 0]];
    const dupPrism = finalizeProceduralMesh(extrudePolygon(closedDup, 10));
    expect(dupPrism.stats.watertight).toBe(true);
    expect(dupPrism.stats.signedVolumeMm3).toBeCloseTo(4000, 0);
  });

  it('evaluates flat-capped sdCone (including wide/short frustums) and sdCylinder accurately without NaN', () => {
    // Wide, short frustum where |r1 - r2| > height (height = 4, r1 = 12, r2 = 2)
    const dCenter = sdCone(0, 0, 2, 0, 0, 0, 0, 0, 4, 12, 2);
    expect(Number.isFinite(dCenter)).toBe(true);
    expect(dCenter).toBeLessThan(0);
    const dAbove = sdCone(0, 0, 6, 0, 0, 0, 0, 0, 4, 12, 2);
    expect(dAbove).toBeCloseTo(2, 4);

    // Flat-capped cylinder: point 2mm above top cap on axis must be +2mm, NOT negative (capsule bug)
    expect(sdCylinder(0, 0, 22, 0, 0, 0, 0, 0, 20, 10)).toBeCloseTo(2, 4);
    expect(sdCylinder(0, 0, 10, 0, 0, 0, 0, 0, 20, 10)).toBeCloseTo(-10, 4);
    expect(sdCylinder(12, 0, 10, 0, 0, 0, 0, 0, 20, 10)).toBeCloseTo(2, 4);

    // Check remaining SDF primitives and booleans
    expect(sdBox(0, 0, 0, 0, 0, 0, 5, 5, 5, 1)).toBeLessThan(0);
    expect(sdEllipsoid(0, 0, 0, 0, 0, 0, 10, 5, 3)).toBeLessThan(0);
    expect(sdTorus(10, 0, 0, 0, 0, 0, 10, 2)).toBeCloseTo(-2, 4);
    expect(sdTaperedCapsule(0, 0, 10, 0, 0, 0, 0, 0, 20, 6, 2)).toBeCloseTo(-4, 4);
    expect(smax(-5, -2, 1)).toBeGreaterThanOrEqual(-2);
    expect(ssub(-5, -2, 1)).toBeGreaterThan(0);
  });

  it('supports closed parallel-transport spline lofts, mergeMeshes, transformMesh, and rejects malformed meshes', () => {
    // Closed circular ring loft with parallel frame
    const loopPts: [number, number, number][] = [];
    for (let i = 0; i < 12; i++) {
      const a = (i / 12) * Math.PI * 2;
      loopPts.push([Math.cos(a) * 20, Math.sin(a) * 20, 0]);
    }
    const torusLoft = finalizeProceduralMesh(
      loftSpline({ points: loopPts, radii: [4, 3], closed: true, frame: 'parallel', segments: 32, radialSegments: 12 }),
    );
    expect(torusLoft.stats.watertight).toBe(true);
    expect(torusLoft.stats.signedVolumeMm3).toBeGreaterThan(1000);

    // mergeMeshes + transformMesh (including negative-scale reflection preserves outward winding)
    const a = colorVertices(extrudeRing(10, 0, 5, 12), () => [255, 0, 0]);
    const b = transformMesh(extrudeRing(10, 0, 5, 12), { translate: [30, 0, 0], scale: [-1, 1, 1] });
    const merged = finalizeProceduralMesh(mergeMeshes([a, b]));
    expect(merged.stats.signedVolumeMm3).toBeGreaterThan(0);
    expect(merged.paint?.idx.length).toBe(merged.stats.vertCount);

    // Malformed mesh validation
    expect(() => finalizeProceduralMesh({ positions: [0, 0, NaN, 1, 0, 0, 0, 1, 0], faces: [0, 1, 2] })).toThrow(/non-finite/i);
    expect(() => finalizeProceduralMesh({ positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], faces: [0, 1, 99] })).toThrow(/invalid face/i);
  });

  it('normalizes custom_svg markup with xmlns and high-res pixel dimensions', () => {
    const norm = normalizeCustomSvg('<svg viewBox="0 0 100 50"><rect width="100" height="50" fill="white"/></svg>');
    expect(norm).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(norm).toContain('width="1024"');
    expect(norm).toContain('height="512"');
    expect(svgToDataUrl(norm)).toMatch(/^data:image\/svg\+xml;base64,/);
    expect(() => normalizeCustomSvg('<div>not svg</div>')).toThrow(/valid <svg/i);
  });
});

describe('proceduralMeshClient sandbox & worker timeout', () => {
  afterEach(() => {
    setProceduralWorkerFactory(null);
  });

  it('runs a procedural JS script and blocks access to fetch/window/globalThis', async () => {
    const res = await runProceduralMeshScript(`
      if (typeof fetch !== 'undefined' || typeof window !== 'undefined' || typeof globalThis !== 'undefined') {
        throw new Error('sandbox leaked globals');
      }
      const m = sdfToMesh(
        (x, y, z) => sdSphere(x, y, z, 0, 0, 10, 10),
        { min: [-12, -12, -2], max: [12, 12, 22], resolutionMm: 3, smoothPasses: 1 }
      );
      return colorVertices(m, () => [40, 180, 220]);
    `);
    expect(res.stats.watertight).toBe(true);
    expect(res.paint?.rgba.slice(0, 4)).toEqual([40, 180, 220, 255]);
  });

  it('terminates the worker cleanly when a script exceeds timeoutMs (infinite loop guard)', async () => {
    let terminated = false;
    const mockWorker: ProceduralWorkerLike = {
      onmessage: null,
      onerror: null,
      postMessage: () => {
        // Simulate an infinite loop that never posts a reply
      },
      terminate: () => {
        terminated = true;
      },
    };
    setProceduralWorkerFactory(() => mockWorker);

    await expect(
      runProceduralMeshScript('while (true) {}', { timeoutMs: 60 }),
    ).rejects.toThrow(/timed out/i);
    expect(terminated).toBe(true);
  });
});

// Integration tests for RUN_MESH_SCRIPT, LOFT_SPLINE, CREATE_SDF MCP commands
vi.mock('../src/hooks/mcp/settleScene', () => ({
  settleScene: vi.fn(async (nodes) => {
    const { useStore } = await import('../src/store/useStore');
    useStore.getState().updateScene({ ...useStore.getState().sceneGraph, nodes }, true);
    return { ok: true };
  }),
}));

describe('proceduralCommands MCP handlers', () => {
  beforeEach(async () => {
    const { useStore } = await import('../src/store/useStore');
    useStore.getState().updateScene({ nodes: [] }, true);
  });

  it('creates and replaces a body via RUN_MESH_SCRIPT, LOFT_SPLINE, and CREATE_SDF', async () => {
    const { proceduralCommands } = await import('../src/hooks/mcp/proceduralCommands');
    const { useStore } = await import('../src/store/useStore');
    const ctx = { store: useStore.getState() };

    const r1 = (await proceduralCommands.RUN_MESH_SCRIPT(
      {
        name: 'scripted_ball',
        code: `
          const m = sdfToMesh((x, y, z) => sdSphere(x, y, z, 0, 0, 10, 10), { min: [-12,-12,-2], max: [12,12,22], resolutionMm: 4 });
          return colorVertices(m, () => [255, 128, 0]);
        `,
      },
      ctx,
    )) as Record<string, unknown>;
    expect(r1.ok).toBe(true);
    expect(r1.hasVertexColors).toBe(true);
    expect((r1.stats as { watertight: boolean }).watertight).toBe(true);

    const node1 = useStore.getState().sceneGraph.nodes.find((n) => n.id === r1.nodeId);
    expect(node1?.meshScript).toContain('sdSphere');

    const r2 = (await proceduralCommands.LOFT_SPLINE(
      {
        name: 'horn',
        points: [[0, 0, 0], [0, 0, 20], [15, 0, 35]],
        radii: [8, 5, 2],
        frame: 'horizon',
        flattenBaseZ: 0,
      },
      ctx,
    )) as Record<string, unknown>;
    expect(r2.ok).toBe(true);
    expect((r2.stats as { watertight: boolean }).watertight).toBe(true);

    const r3 = (await proceduralCommands.CREATE_SDF(
      {
        name: 'ergo_grip',
        tree: {
          op: 'smooth_union',
          k: 6,
          children: [
            { type: 'capsule', a: [0, 0, 5], b: [0, 0, 30], radius: 8 },
            { type: 'sphere', center: [0, 0, 32], radius: 11 },
          ],
        },
        resolutionMm: 3,
      },
      ctx,
    )) as Record<string, unknown>;
    expect(r3.ok).toBe(true);
    expect((r3.stats as { watertight: boolean }).watertight).toBe(true);

    // Hot-swap r1 via replaceId
    const r4 = (await proceduralCommands.RUN_MESH_SCRIPT(
      {
        replaceId: r1.nodeId as string,
        code: `return extrudeRing(15, 6, 12, 24);`,
      },
      ctx,
    )) as Record<string, unknown>;
    expect(r4.ok).toBe(true);
    expect(r4.replaced).toBe(true);
    expect(r4.nodeId).toBe(r1.nodeId);
    expect(r4.hasVertexColors).toBe(false);

    // Reject invalid bounds & empty radii cleanly
    const badBounds = (await proceduralCommands.CREATE_SDF(
      { tree: { type: 'sphere', radius: 10 }, bounds: { min: [0, 0], max: [1, 1, 1] } },
      ctx,
    )) as Record<string, unknown>;
    expect(badBounds.ok).toBe(false);

    const badRadii = (await proceduralCommands.LOFT_SPLINE(
      { points: [[0, 0, 0], [0, 0, 10]], radii: [] },
      ctx,
    )) as Record<string, unknown>;
    expect(badRadii.ok).toBe(false);

    // Sandbox exposes revolveProfile
    const rRev = (await proceduralCommands.RUN_MESH_SCRIPT(
      {
        name: 'fluted_cup',
        code: `
          const m = revolveProfile({
            profile: [[20, 0], [26, 40], [24, 50]],
            segments: 36,
            twistDeg: 30,
            displace: (_z, theta) => 1.2 * Math.sin(10 * theta),
          });
          return colorVertices(m, () => [180, 140, 100]);
        `,
      },
      ctx,
    )) as Record<string, unknown>;
    expect(rRev.ok).toBe(true);
    expect(rRev.hasVertexColors).toBe(true);
    expect((rRev.stats as { watertight: boolean }).watertight).toBe(true);

    // CREATE_SDF: smooth_subtract accepts 2-element children fallback cleanly
    const subFallback = (await proceduralCommands.CREATE_SDF(
      {
        name: 'sub_children_ok',
        tree: {
          op: 'smooth_subtract',
          k: 2,
          children: [
            { type: 'box', size: [30, 30, 30] },
            { type: 'sphere', center: [0, 0, 15], radius: 12 },
          ],
        },
        resolutionMm: 4,
      },
      ctx,
    )) as Record<string, unknown>;
    expect(subFallback.ok).toBe(true);
    expect((subFallback.stats as { watertight: boolean }).watertight).toBe(true);

    // CREATE_SDF: helpful validation errors for common schema mistakes
    const badSubLen = (await proceduralCommands.CREATE_SDF(
      {
        tree: {
          op: 'smooth_subtract',
          k: 2,
          children: [{ type: 'sphere', radius: 10 }],
        },
      },
      ctx,
    )) as Record<string, unknown>;
    expect(badSubLen.ok).toBe(false);
    expect(String(badSubLen.error)).toMatch(/a.*b.*children.*2/i);

    const badBoxHalfExtents = (await proceduralCommands.CREATE_SDF(
      {
        tree: { type: 'box', halfExtents: [10, 10, 10] },
      },
      ctx,
    )) as Record<string, unknown>;
    expect(badBoxHalfExtents.ok).toBe(false);
    expect(String(badBoxHalfExtents.error)).toMatch(/halfExtents/i);
    expect(String(badBoxHalfExtents.error)).toMatch(/size/i);

    const badCylP0 = (await proceduralCommands.CREATE_SDF(
      {
        tree: { type: 'cylinder', p0: [0, 0, 0], p1: [0, 0, 20], radius: 5 },
      },
      ctx,
    )) as Record<string, unknown>;
    expect(badCylP0.ok).toBe(false);
    expect(String(badCylP0.error)).toMatch(/p0/i);
    expect(String(badCylP0.error)).toMatch(/a:.*b:/i);

    const badCylCenter = (await proceduralCommands.CREATE_SDF(
      {
        tree: { type: 'cylinder', center: [0, 0, 10], height: 20, radius: 5 },
      },
      ctx,
    )) as Record<string, unknown>;
    expect(badCylCenter.ok).toBe(false);
    expect(String(badCylCenter.error)).toMatch(/center/i);
    expect(String(badCylCenter.error)).toMatch(/a:.*b:/i);
  });
});

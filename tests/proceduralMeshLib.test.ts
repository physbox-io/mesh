import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import {
  colorVertices,
  extrudePolygon,
  extrudeRing,
  finalizeProceduralMesh,
  loftSpline,
  sdCapsule,
  sdfToMesh,
  sdSphere,
  smin,
} from '../src/utils/proceduralMeshLib';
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

    // Also test ring with inner hole
    const ring = finalizeProceduralMesh(extrudeRing(25, 12, 10, 32));
    expect(ring.stats.watertight).toBe(true);
    const expectedVol = Math.PI * (25 * 25 - 12 * 12) * 10;
    expect(ring.stats.signedVolumeMm3).toBeGreaterThan(expectedVol * 0.97);
    expect(ring.stats.signedVolumeMm3).toBeLessThan(expectedVol * 1.03);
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
  });
});

/**
 * physics_build_scene warns when a body specifies both non-empty `scad` and
 * non-empty `geoms`, and stays silent when only one is given.
 */
import { describe, it, expect, vi, beforeAll } from 'vitest';

const g = globalThis as Record<string, unknown>;
g.window = g;
g.document = { visibilityState: 'hidden' };
g.alert = () => {};
if (!('navigator' in g)) g.navigator = { hardwareConcurrency: 4 };

const boxCompiled = () => {
  const s = 0.01;
  const renderVertices = [
    -s, -s, -s, s, -s, -s, s, s, -s, -s, s, -s,
    -s, -s, s, s, -s, s, s, s, s, -s, s, s,
  ];
  const vertices: number[] = [];
  for (let i = 0; i < renderVertices.length; i += 3) {
    vertices.push(renderVertices[i], renderVertices[i + 2], -renderVertices[i + 1]);
  }
  const faces = [
    0, 2, 1, 0, 3, 2,
    4, 5, 6, 4, 6, 7,
    0, 1, 5, 0, 5, 4,
    2, 3, 7, 2, 7, 6,
    1, 2, 6, 1, 6, 5,
    3, 0, 4, 3, 4, 7,
  ];
  return { vertices, faces, renderVertices };
};

vi.mock('../src/utils/openscad', () => ({
  compileSCAD: vi.fn(async () => boxCompiled()),
  compileBodyScad: vi.fn(async () => boxCompiled()),
  isCompilerReady: () => true,
  loadCompiler: () => Promise.resolve(),
  setScadCompileListener: () => {},
}));

vi.mock('../src/store/physicsWorkerClient', () => {
  class PhysicsWorkerClient {
    meshFiles = undefined;
    onFrame = null; onBreak = null; onImpact = null; onError = null;
    build() { return Promise.resolve({ ok: true }); }
    setEnv() {} setSound() {} setPlaying() {} resume() {} tick() {} terminate() {} clearHistory() {}
    hasPendingWork() { return false; }
  }
  return { PhysicsWorkerClient };
});

/* eslint-disable @typescript-eslint/no-explicit-any */
let useStore: any;
let sceneCommands: any;

beforeAll(async () => {
  ({ useStore } = await import('../src/store/useStore'));
  ({ sceneCommands } = await import('../src/hooks/mcp/sceneCommands'));
});

const ctx = () => ({ store: useStore.getState(), toId: (v: unknown) => v });

describe('physics_build_scene scad + geoms conflict warning', () => {
  it('emits a warning when a body specifies both non-empty scad and non-empty geoms', async () => {
    const res = await sceneCommands.BUILD_SCENE({
      bodies: [
        {
          id: 'bracket',
          name: 'bracket',
          static: true,
          scad: 'cube([20, 20, 20]);',
          geoms: [{ type: 'box', size: [10, 10, 10] }],
        },
      ],
    }, ctx()) as { ok: boolean; warnings?: string[] };

    expect(res.ok).toBe(true);
    expect(res.warnings).toBeDefined();
    expect(res.warnings).toHaveLength(1);
    expect(res.warnings![0]).toMatch(/bracket/);
    expect(res.warnings![0]).toMatch(/scad/);
    expect(res.warnings![0]).toMatch(/geoms/);
  });

  it('emits a warning for nested child bodies with both scad and geoms, and preserves joint axis warnings', async () => {
    const res = await sceneCommands.BUILD_SCENE({
      bodies: [
        {
          id: 'base',
          name: 'base',
          static: true,
          geoms: [{ type: 'box', size: [20, 20, 10] }],
          children: [
            {
              id: 'arm',
              name: 'arm',
              joints: [{ type: 'hinge' }],
              scad: 'cube([10, 10, 10]);',
              geoms: [{ type: 'box', size: [5, 5, 5] }],
            },
          ],
        },
      ],
    }, ctx()) as { ok: boolean; warnings?: string[] };

    expect(res.ok).toBe(true);
    expect(res.warnings).toBeDefined();
    expect(res.warnings!.some((w) => w.includes("'arm'") && w.includes('scad') && w.includes('geoms'))).toBe(true);
    expect(res.warnings!.some((w) => w.includes('hinge with no axis'))).toBe(true);
  });

  it('does not emit a warning when only scad is passed (geoms omitted or empty)', async () => {
    const resOmitted = await sceneCommands.BUILD_SCENE({
      bodies: [
        {
          id: 'scad_only',
          name: 'scad_only',
          static: true,
          scad: 'cube([20, 20, 20]);',
        },
      ],
    }, ctx()) as { ok: boolean; warnings?: string[] };

    expect(resOmitted.ok).toBe(true);
    expect(resOmitted.warnings).toBeUndefined();

    const resEmptyGeoms = await sceneCommands.BUILD_SCENE({
      bodies: [
        {
          id: 'scad_empty_geoms',
          name: 'scad_empty_geoms',
          static: true,
          scad: 'cube([20, 20, 20]);',
          geoms: [],
        },
      ],
    }, ctx()) as { ok: boolean; warnings?: string[] };

    expect(resEmptyGeoms.ok).toBe(true);
    expect(resEmptyGeoms.warnings).toBeUndefined();
  });

  it('does not emit a warning when only geoms is passed (scad omitted or whitespace)', async () => {
    const resGeomsOnly = await sceneCommands.BUILD_SCENE({
      bodies: [
        {
          id: 'box_only',
          name: 'box_only',
          static: true,
          geoms: [{ type: 'box', size: [10, 10, 10] }],
        },
        {
          id: 'box_blank_scad',
          name: 'box_blank_scad',
          static: true,
          scad: '   \n  ',
          geoms: [{ type: 'box', size: [10, 10, 10] }],
        },
      ],
    }, ctx()) as { ok: boolean; warnings?: string[] };

    expect(resGeomsOnly.ok).toBe(true);
    expect(resGeomsOnly.warnings).toBeUndefined();
  });
});

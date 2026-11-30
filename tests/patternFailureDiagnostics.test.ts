import { describe, it, expect, vi, afterEach } from 'vitest';
import type { SceneGeom } from '../src/types/scene';
import type { SurfaceTexture } from '../src/utils/surfaceTexture';
import * as textureClient from '../src/utils/textureClient';
import { useStore } from '../src/store/useStore';
import { applySinglePatternToBody, describePatternFailure } from '../src/hooks/mcp/bodyFeatures';

describe('physics_apply_pattern failure diagnostics', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const baseTexture: SurfaceTexture = {
    pattern: 'scales',
    depthM: -0.0015,
    cellM: 0.0004,
    seedAt: [0, 0, 0.01],
    seedNormal: [0, 0, 1],
  };

  it('reports specific timeout diagnostics with triangle count and hints on dense meshes', () => {
    const denseMesh: SceneGeom = {
      name: 'coiled_spline',
      type: 'mesh',
      size: [],
      rgba: [0.6, 0.6, 0.6, 1],
      faces: new Array(98_000 * 3).fill(0),
    };
    const msg = describePatternFailure({
      geom: denseMesh,
      texture: baseTexture,
      buildError: 'The surface pattern build timed out.',
      hasSurface: false,
    });
    expect(msg).toContain('timed out');
    expect(msg).toContain('98,000-triangle mesh');
    expect(msg).toContain('cellMm=0.4');
    expect(msg).toContain('physics_knife');
    expect(msg).toContain('loftSpline({ ..., displace })');
    expect(msg).toContain('physics_run_mesh_script');
  });

  it('reports self-folding and zero-extent region reasons with actionable hints', () => {
    const boxGeom: SceneGeom = { name: 'box_geom', type: 'box', size: [0.02, 0.02, 0.02], rgba: [0.5, 0.5, 0.5, 1] };

    const foldMsg = describePatternFailure({
      geom: boxGeom,
      texture: baseTexture,
      regionReason: 'the surface folded through itself at every depth tried.',
      hasSurface: true,
    });
    expect(foldMsg).toContain('folded through itself');
    expect(foldMsg).toContain('depthMm');

    const zeroMsg = describePatternFailure({
      geom: boxGeom,
      texture: baseTexture,
      regionReason: 'the face has zero extent.',
      hasSurface: true,
    });
    expect(zeroMsg).toContain('zero extent');
    expect(zeroMsg).toContain('physics_knife');
    expect(zeroMsg).toContain('projection');
  });

  it('returns specific diagnostics when surface builder returns null without error', () => {
    const meshGeom: SceneGeom = {
      name: 'tube_mesh',
      type: 'mesh',
      size: [],
      rgba: [0.5, 0.5, 0.5, 1],
      faces: new Array(1200 * 3).fill(0),
    };
    const msg = describePatternFailure({
      geom: meshGeom,
      texture: baseTexture,
      buildError: null,
      hasSurface: false,
    });
    expect(msg).toContain('1,200-triangle mesh');
    expect(msg).toContain('returned no geometry');
    expect(msg).toContain('physics_knife');
  });

  it('surfaces worker timeout error through applySinglePatternToBody instead of generic fallback', async () => {
    useStore.setState({
      sceneGraph: {
        ...useStore.getState().sceneGraph,
        nodes: [
          {
            id: 'diag_box',
            name: 'diag_box',
            pos: [0, 0, 0.02],
            geoms: [
              {
                name: 'diag_box_geom',
                type: 'box',
                size: [0.02, 0.02, 0.02],
                rgba: [0.7, 0.7, 0.7, 1],
              },
            ],
            joints: [],
            children: [],
          },
        ],
      },
    });

    vi.spyOn(textureClient, 'requestTexturedSurfaceWithStatus').mockResolvedValue({
      surface: null,
      error: 'The surface pattern build timed out.',
    });

    const res = await applySinglePatternToBody('diag_box', {
      at: [0, 0, 20],
      normal: [0, 0, 1],
      pattern: 'scales',
      preview: true,
    });

    expect(res.ok).toBe(false);
    expect(res.error).not.toBe('The pattern could not be laid on that face.');
    expect(res.error).toContain('timed out');
    expect(res.error).toContain('physics_knife');
    expect(res.error).toContain('loftSpline({ ..., displace })');
  });
});

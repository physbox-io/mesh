import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { isSoftwareWebGL } from '../src/utils/viewportCapture';
import { exportPrintFiles } from '../src/utils/printExport';
import { useStore } from '../src/store/useStore';
import { usePathTraceStatus, useViewQuality } from '../src/store/viewQualityStore';
import { viewCommands } from '../src/hooks/mcp/viewCommands';
import { physicsGlobals } from '../src/physicsGlobals';
import type { SceneNode } from '../src/types/scene';

describe('dogfooding fixes: software WebGL, render=true present, SCAD paint clear, print bed warning', () => {
  describe('isSoftwareWebGL', () => {
    it('detects SwiftShader and llvmpipe via WEBGL_debug_renderer_info', () => {
      const makeGl = (renderer: string) => ({
        getContext: () => ({
          RENDERER: 0x1f01,
          getExtension: (name: string) =>
            name === 'WEBGL_debug_renderer_info' ? { UNMASKED_RENDERER_WEBGL: 0x9246 } : null,
          getParameter: (param: number) => (param === 0x9246 ? renderer : 'WebGL'),
        }) as unknown as WebGLRenderingContext,
      });
      expect(isSoftwareWebGL(makeGl('ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)))'))).toBe(true);
      expect(isSoftwareWebGL(makeGl('llvmpipe (LLVM 15.0.7, 256 bits)'))).toBe(true);
      expect(isSoftwareWebGL(makeGl('ANGLE (NVIDIA, NVIDIA GeForce RTX 4090 Direct3D11)'))).toBe(false);
      expect(isSoftwareWebGL(null)).toBe(false);
    });
  });

  describe('SCREENSHOT render=true synchronous present before toDataURL', () => {
    let origWindow: typeof globalThis.window;
    let origGl: typeof physicsGlobals._physics_gl;
    let origPresent: typeof physicsGlobals._physics_presentPathTrace;
    let origComposer: typeof physicsGlobals._physics_composer;

    beforeEach(() => {
      origWindow = globalThis.window;
      origGl = physicsGlobals._physics_gl;
      origPresent = physicsGlobals._physics_presentPathTrace;
      origComposer = physicsGlobals._physics_composer;
      (globalThis as Record<string, unknown>).window = physicsGlobals;
    });

    afterEach(() => {
      (globalThis as Record<string, unknown>).window = origWindow;
      physicsGlobals._physics_gl = origGl;
      physicsGlobals._physics_presentPathTrace = origPresent;
      physicsGlobals._physics_composer = origComposer;
      useViewQuality.getState().setPathTrace(false);
      usePathTraceStatus.getState().set({ phase: 'waiting', samples: 0 });
    });

    it('calls _physics_presentPathTrace synchronously before toDataURL when samples > 0', async () => {
      const calls: string[] = [];
      const canvas = {
        width: 640,
        height: 400,
        toDataURL: vi.fn(() => {
          calls.push('toDataURL');
          return 'data:image/png;base64,iVBORw0KGgo=';
        }),
      } as unknown as HTMLCanvasElement;

      physicsGlobals._physics_gl = {
        domElement: canvas,
        render: vi.fn(() => calls.push('gl.render')),
      } as unknown as typeof physicsGlobals._physics_gl;
      physicsGlobals._physics_presentPathTrace = vi.fn(() => {
        calls.push('presentPathTrace');
        return true;
      });
      physicsGlobals._physics_composer = undefined;

      useViewQuality.getState().setPathTrace(true);
      usePathTraceStatus.getState().set({ phase: 'rendering', samples: 16 });

      const res = await viewCommands.SCREENSHOT(
        { render: true, renderSamples: 16 },
        { store: useStore.getState() } as never,
      ) as { ok?: boolean; view?: { renderSamples?: number } };

      expect(res.ok).toBe(true);
      expect(res.view?.renderSamples).toBe(16);
      expect(calls).toEqual(['presentPathTrace', 'toDataURL']);
    });

    it('falls back to raster renderViewportNow if _physics_presentPathTrace returns false', async () => {
      const calls: string[] = [];
      const canvas = {
        width: 640,
        height: 400,
        toDataURL: vi.fn(() => {
          calls.push('toDataURL');
          return 'data:image/png;base64,iVBORw0KGgo=';
        }),
      } as unknown as HTMLCanvasElement;

      physicsGlobals._physics_gl = {
        domElement: canvas,
        render: vi.fn(() => calls.push('gl.render')),
      } as unknown as typeof physicsGlobals._physics_gl;
      physicsGlobals._physics_composer = {
        render: vi.fn(() => calls.push('composer.render')),
      } as unknown as typeof physicsGlobals._physics_composer;
      physicsGlobals._physics_presentPathTrace = vi.fn(() => {
        calls.push('presentPathTrace');
        return false;
      });

      useViewQuality.getState().setPathTrace(true);
      usePathTraceStatus.getState().set({ phase: 'rendering', samples: 8 });

      const res = await viewCommands.SCREENSHOT(
        { render: true, renderSamples: 8 },
        { store: useStore.getState() } as never,
      ) as { ok?: boolean; view?: { renderSamples?: number } };

      expect(res.ok).toBe(true);
      expect(res.view?.renderSamples).toBe(0);
      expect(calls).toEqual(['presentPathTrace', 'composer.render', 'toDataURL']);
    });

    it('prepareOnly=true waits for shader compile to reach rendering phase and skips toDataURL', async () => {
      const toDataURL = vi.fn(() => 'data:image/png;base64,iVBORw0KGgo=');
      physicsGlobals._physics_gl = {
        domElement: { width: 640, height: 400, toDataURL } as unknown as HTMLCanvasElement,
        render: vi.fn(),
      } as unknown as typeof physicsGlobals._physics_gl;

      usePathTraceStatus.getState().set({ phase: 'compiling', samples: 0 });
      const pending = viewCommands.SCREENSHOT(
        { render: true, prepareOnly: true },
        { store: useStore.getState() } as never,
      ) as Promise<{ ok?: boolean; prepared?: boolean; compiled?: boolean }>;

      await new Promise((r) => setTimeout(r, 20));
      usePathTraceStatus.getState().set({ phase: 'rendering', samples: 1 });

      const res = await pending;
      expect(res.ok).toBe(true);
      expect(res.prepared).toBe(true);
      expect(res.compiled).toBe(true);
      expect(toDataURL).not.toHaveBeenCalled();
    });

    it('returns an explicit error when the WebGL context is lost', async () => {
      physicsGlobals._physics_gl = {
        domElement: { width: 640, height: 400, toDataURL: vi.fn() } as unknown as HTMLCanvasElement,
        render: vi.fn(),
        getContext: () => ({ isContextLost: () => true }),
      } as unknown as typeof physicsGlobals._physics_gl;

      const res = await viewCommands.SCREENSHOT(
        { render: true },
        { store: useStore.getState() } as never,
      ) as { ok?: boolean; error?: string };

      expect(res.ok).toBe(false);
      expect(res.error).toContain('WebGL context was lost');
    });
  });

  describe('updateNodeScad clears stale vertex-index paint', () => {
    it('deletes geom.paint when SCAD mesh vertices are replaced', () => {
      const node: SceneNode = {
        id: 'scad_part',
        name: 'SCAD Part',
        type: 'body',
        pos: [0, 0, 0],
        scad: 'cube(10);',
        geoms: [{
          id: 'g1',
          name: 'SCAD Part_mesh',
          type: 'mesh',
          dynamic: true,
          vertices: [0, 0, 0, 0.01, 0, 0, 0, 0.01, 0],
          renderVertices: [0, 0, 0, 0.01, 0, 0, 0, 0, 0.01],
          faces: [0, 1, 2],
          paint: { res: 1, colors: [255, 0, 0, 255] } as never,
        }],
      };
      useStore.setState({
        sceneGraph: { name: 'test', nodes: [node] },
      });

      useStore.getState().updateNodeScad(
        'scad_part',
        'cube(20);',
        {
          vertices: [0, 0, 0, 0.02, 0, 0, 0, 0.02, 0, 0, 0, 0.02],
          renderVertices: [0, 0, 0, 0.02, 0, 0, 0, 0, 0.02, 0, 0.02, 0],
          faces: [0, 1, 2, 0, 1, 3],
        },
        true,
        true,
      );

      const updated = useStore.getState().sceneGraph.nodes[0];
      expect(updated.geoms?.[0]?.paint).toBeUndefined();
    });
  });

  describe('exportPrintFiles split bed-size warning', () => {
    const makeSplitSection = (splitBedMm: [number, number, number]): SceneNode => ({
      id: 'sec1',
      name: 'sec1',
      type: 'body',
      pos: [0, 0, 0.02],
      printPose: {
        up: [0, 0, 1],
        spinDeg: 0,
        cutFor: {
          bedMm: splitBedMm,
          marginMm: 5,
        },
      },
      geoms: [{
        id: 'g1',
        name: 'g1',
        type: 'box',
        size: [0.02, 0.02, 0.02],
        rgba: [0.8, 0.5, 0.2, 1],
      }],
    });

    it('does not warn when plating sections split for a smaller bed onto a larger bed', () => {
      const res = exportPrintFiles({ name: 'test', nodes: [makeSplitSection([120, 120, 120])] }, {
        format: '3mf',
        plate: true,
        bed: { widthMm: 180, depthMm: 180, heightMm: 180 },
      });
      expect(res.warnings.some((w) => w.includes('Sections were split for a'))).toBe(false);
    });

    it('warns when plating sections split for a larger bed onto a smaller bed', () => {
      const res = exportPrintFiles({ name: 'test', nodes: [makeSplitSection([256, 256, 256])] }, {
        format: '3mf',
        plate: true,
        bed: { widthMm: 180, depthMm: 180, heightMm: 180 },
      });
      expect(res.warnings.some((w) => w.includes('Sections were split for a 256 × 256 × 256 mm bed'))).toBe(true);
    });
  });
});

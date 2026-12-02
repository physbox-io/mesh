// @vitest-environment jsdom
import React, { Profiler, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import type { SceneNode } from '../src/types/scene';

// Mock heavy R3F / WebGL hook for RenderOnChange & DimensionOverlay tests
const invalidateMock = vi.fn();
let latestFrameCallback: ((state: unknown, delta: number) => void) | null = null;
let mockScene = new THREE.Scene();
vi.mock('@react-three/fiber', () => ({
  useThree: (selector: (s: unknown) => unknown) =>
    selector({
      invalidate: invalidateMock,
      scene: mockScene,
      gl: { domElement: { parentElement: document.body } },
    }),
  useFrame: (cb: (state: unknown, delta: number) => void) => {
    latestFrameCallback = cb;
  },
}));

// Stub matchMedia for jsdom (used by useCoarsePointer)
Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: vi.fn().mockImplementation((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })),
});

import { useStore } from '../src/store/useStore';
import { LeftSidebar } from '../src/components/palette/LeftSidebar';
import { HierarchyTree } from '../src/components/HierarchyTree';
import { InspectorPanel } from '../src/components/inspector/InspectorPanel';
import { CombineCard } from '../src/components/inspector/CombineCard';
import { HardwarePartCard } from '../src/components/inspector/HardwarePartCard';
import { JointTypeCard } from '../src/components/inspector/JointTypeCard';
import { ConstraintsCard } from '../src/components/inspector/ConstraintsCard';
import { RenderOnChange } from '../src/components/scene/RenderOnChange';
import { DimensionOverlay } from '../src/components/scene/DimensionOverlay';
import { StaticBoxInstances } from '../src/components/scene/SceneLayer';
import { useCardCollapse } from '../src/hooks/useCardCollapse';

function makeNodes(count: number): SceneNode[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `body_${i}`,
    name: `Body ${i}`,
    pos: [i * 0.1, 0, 0.05] as [number, number, number],
    geoms: [
      {
        name: `body_${i}_box`,
        type: 'box' as const,
        size: [0.04, 0.04, 0.04] as [number, number, number],
        rgba: [0.5, 0.6, 0.7, 1] as [number, number, number, number],
      },
    ],
    children: [],
  }));
}

describe('UI performance benchmarks', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    invalidateMock.mockReset();
    latestFrameCallback = null;
    mockScene = new THREE.Scene();
    useStore.setState({
      sceneGraph: { nodes: makeNodes(40) },
      selectedNodeId: 'body_0',
      extraSelectedIds: [],
      hiddenNodeIds: [],
      isPlaying: false,
      isSettingsOpen: false,
      scadCompileCount: 0,
      machineTarget: 'none',
      gestureStatus: null,
    });
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it('1. LeftSidebar + ComponentPalette render cost during 50 property edits', () => {
    let commits = 0;
    let totalActualMs = 0;
    const onRender: React.ProfilerOnRenderCallback = (_id, phase, actualDuration) => {
      if (phase === 'update') {
        commits += 1;
        totalActualMs += actualDuration;
      }
    };

    act(() => {
      root.render(
        <Profiler id="LeftSidebar" onRender={onRender}>
          <LeftSidebar onAddNoteCard={() => {}} />
        </Profiler>,
      );
    });

    const t0 = performance.now();
    for (let i = 1; i <= 50; i++) {
      act(() => {
        const prev = useStore.getState().sceneGraph.nodes;
        const nextNodes = prev.map((n, idx) =>
          idx === 0 ? { ...n, pos: [i * 0.001, 0, 0.05] as [number, number, number] } : n,
        );
        useStore.setState({ sceneGraph: { nodes: nextNodes } });
      });
    }
    const wallMs = performance.now() - t0;

    console.log(`[PERF] LeftSidebar (50 pos edits, 40 nodes): commits=${commits}, actual=${totalActualMs.toFixed(2)}ms, wall=${wallMs.toFixed(2)}ms`);
    expect(commits).toBeGreaterThanOrEqual(0);
  });

  it('2. HierarchyTree render cost during 40 selection toggles (null <-> body_i)', () => {
    let commits = 0;
    let totalActualMs = 0;
    const onRender: React.ProfilerOnRenderCallback = (_id, phase, actualDuration) => {
      if (phase === 'update') {
        commits += 1;
        totalActualMs += actualDuration;
      }
    };

    act(() => {
      root.render(
        <Profiler id="HierarchyTree" onRender={onRender}>
          <HierarchyTree />
        </Profiler>,
      );
    });

    const t0 = performance.now();
    for (let i = 0; i < 40; i++) {
      act(() => {
        useStore.setState({ selectedNodeId: i % 2 === 0 ? null : `body_${i % 10}` });
      });
    }
    const wallMs = performance.now() - t0;

    console.log(`[PERF] HierarchyTree (40 selection toggles, 40 nodes): commits=${commits}, actual=${totalActualMs.toFixed(2)}ms, wall=${wallMs.toFixed(2)}ms`);
    expect(commits).toBeGreaterThanOrEqual(0);
  });

  it('3. InspectorPanel resize drag (60 mousemove events)', () => {
    let commits = 0;
    let totalActualMs = 0;
    const onRender: React.ProfilerOnRenderCallback = (_id, phase, actualDuration) => {
      if (phase === 'update') {
        commits += 1;
        totalActualMs += actualDuration;
      }
    };

    const threeSceneRef = { current: null };
    act(() => {
      root.render(
        <Profiler id="InspectorPanel" onRender={onRender}>
          <InspectorPanel threeSceneRef={threeSceneRef} />
        </Profiler>,
      );
    });

    const handle = container.querySelector('[title="Drag to resize panel"]') as HTMLElement;
    expect(handle).toBeTruthy();

    Object.defineProperty(window, 'innerWidth', { value: 1440, configurable: true });

    const t0 = performance.now();
    act(() => {
      handle.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 1060 }));
    });
    for (let i = 0; i < 60; i++) {
      act(() => {
        window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 1060 - i * 3 }));
      });
    }
    act(() => {
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });
    const wallMs = performance.now() - t0;

    console.log(`[PERF] InspectorPanel (60 resize mousemoves): commits=${commits}, actual=${totalActualMs.toFixed(2)}ms, wall=${wallMs.toFixed(2)}ms`);
    expect(commits).toBeLessThanOrEqual(1);
  });

  it('4. RenderOnChange invalidate() calls on 80 non-visual store updates', () => {
    act(() => {
      root.render(<RenderOnChange />);
    });
    invalidateMock.mockClear();

    const t0 = performance.now();
    for (let i = 0; i < 20; i++) {
      useStore.setState({ isSettingsOpen: i % 2 === 0 });
      useStore.setState({ scadCompileCount: i });
      useStore.setState({ gestureStatus: `Move ${i} mm` });
      useStore.setState({ machineTarget: i % 2 === 0 ? 'printer' : 'cnc' });
    }
    const wallMs = performance.now() - t0;

    console.log(`[PERF] RenderOnChange (80 non-visual updates): invalidations=${invalidateMock.mock.calls.length}, wall=${wallMs.toFixed(2)}ms`);
    expect(invalidateMock).toHaveBeenCalledTimes(0);
  });

  it('5. useCardCollapse parent re-renders on 40 selection changes', () => {
    let parentRenders = 0;
    function FakeApp() {
      parentRenders += 1;
      useCardCollapse();
      return <aside className="glass-panel"><div><h3>Card</h3></div></aside>;
    }

    act(() => {
      root.render(<FakeApp />);
    });
    parentRenders = 0;

    const t0 = performance.now();
    for (let i = 0; i < 40; i++) {
      act(() => {
        useStore.setState({ selectedNodeId: `body_${i % 10}` });
      });
    }
    const wallMs = performance.now() - t0;

    console.log(`[PERF] useCardCollapse parent (40 selections): parentRenders=${parentRenders}, wall=${wallMs.toFixed(2)}ms`);
    expect(parentRenders).toBe(0);
  });

  it('6. Inspector cards ignore unrelated sceneGraph edits (50 updates to another body)', () => {
    let commits = 0;
    let totalActualMs = 0;
    const onRender: React.ProfilerOnRenderCallback = (_id, phase, actualDuration) => {
      if (phase === 'update') {
        commits += 1;
        totalActualMs += actualDuration;
      }
    };

    const selectedNode = useStore.getState().sceneGraph.nodes[0];
    act(() => {
      root.render(
        <Profiler id="InspectorSceneGraphCards" onRender={onRender}>
          <CombineCard node={selectedNode} />
          <HardwarePartCard node={selectedNode} />
          <JointTypeCard node={selectedNode} />
          <ConstraintsCard node={selectedNode} />
        </Profiler>,
      );
    });

    const t0 = performance.now();
    for (let i = 1; i <= 50; i++) {
      act(() => {
        const prev = useStore.getState().sceneGraph.nodes;
        const nextNodes = prev.map((n, idx) =>
          idx === 1 ? { ...n, pos: [i * 0.002, 0, 0.05] as [number, number, number] } : n,
        );
        useStore.setState({ sceneGraph: { nodes: nextNodes } });
      });
    }
    const wallMs = performance.now() - t0;

    console.log(`[PERF] Inspector cards (50 unrelated body edits): commits=${commits}, actual=${totalActualMs.toFixed(2)}ms, wall=${wallMs.toFixed(2)}ms`);
    expect(commits).toBe(0);
  });

  it('7. StaticBoxInstances selection swaps (200 boxes x 40 clicks)', () => {
    const count = 200;
    const geoms = Array.from({ length: count }, (_, i) => ({
      name: `box_${i}`,
      nodeId: `body_${i}`,
      type: 'box' as const,
      rgba: [0.6, 0.6, 0.6, 1] as [number, number, number, number],
      staticBody: true,
    }));
    const xpos = new Float64Array(count * 3);
    const xmat = new Float64Array(count * 9);
    const geomSize = new Float64Array(count * 3);
    for (let i = 0; i < count; i++) {
      xpos[i * 3] = i * 0.1;
      xmat[i * 9] = 1; xmat[i * 9 + 4] = 1; xmat[i * 9 + 8] = 1;
      geomSize[i * 3] = 0.04; geomSize[i * 3 + 1] = 0.04; geomSize[i * 3 + 2] = 0.04;
    }
    const nameToId = new Map(geoms.map((g, idx) => [g.name, idx]));
    const mjName2Id = vi.fn((_m: unknown, _t: unknown, name: string) => nameToId.get(name) ?? -1);
    const model = { ngeom: count, geom_size: geomSize } as never;
    const data = { geom_xpos: xpos, geom_xmat: xmat } as never;
    const mujoco = { mj_name2id: mjName2Id, mjtObj: { mjOBJ_GEOM: { value: 5 } } } as never;
    const setSelected = () => {};

    // Provide a minimal InstancedMesh-like DOM element stub for jsdom
    const setMatrixAt = vi.fn();
    const origCreate = document.createElement.bind(document);
    const createSpy = vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const el = origCreate(tag) as unknown as Record<string, unknown>;
      if (tag.toLowerCase() === 'instancedmesh') {
        el.setMatrixAt = setMatrixAt;
        el.setColorAt = vi.fn();
        el.computeBoundingSphere = vi.fn();
        el.instanceMatrix = { needsUpdate: false };
        el.instanceColor = { needsUpdate: false };
      }
      return el as unknown as HTMLElement;
    }) as typeof document.createElement);

    try {
      act(() => {
        root.render(
          <StaticBoxInstances
            geoms={geoms}
            model={model}
            data={data}
            mujoco={mujoco}
            setSelectedNodeId={setSelected}
            hiddenNodeId={null}
          />,
        );
      });
      mjName2Id.mockClear();
      setMatrixAt.mockClear();

      const t0 = performance.now();
      for (let i = 0; i < 40; i++) {
        act(() => {
          root.render(
            <StaticBoxInstances
              geoms={geoms}
              model={model}
              data={data}
              mujoco={mujoco}
              setSelectedNodeId={setSelected}
              hiddenNodeId={`body_${i}`}
            />,
          );
        });
      }
      const wallMs = performance.now() - t0;

      console.log(`[PERF] StaticBoxInstances (200 boxes x 40 clicks): mj_name2id=${mjName2Id.mock.calls.length}, setMatrixAt=${setMatrixAt.mock.calls.length}, wall=${wallMs.toFixed(2)}ms`);
      expect(mjName2Id).toHaveBeenCalledTimes(0);
      expect(setMatrixAt.mock.calls.length).toBeLessThanOrEqual(80);
    } finally {
      createSpy.mockRestore();
    }
  });

  it('8. DimensionOverlay paused ortho pan/zoom (60 frames, 40 meshes)', () => {
    for (let i = 0; i < 40; i++) {
      const group = new THREE.Group();
      group.name = `body_${i}`;
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.1, 0.1));
      group.add(mesh);
      mockScene.add(group);
    }
    const traverseSpy = vi.spyOn(mockScene, 'traverse');
    useStore.setState({ dimsEnabled: true, cameraView: 'topDown', isPlaying: false, selectedNodeId: null });

    let commits = 0;
    const onRender: React.ProfilerOnRenderCallback = (_id, phase) => {
      if (phase === 'update') commits += 1;
    };

    act(() => {
      root.render(
        <Profiler id="DimensionOverlay" onRender={onRender}>
          <DimensionOverlay />
        </Profiler>,
      );
    });
    expect(latestFrameCallback).toBeTruthy();

    const ortho = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 100);
    ortho.position.set(0, 5, 0);
    ortho.lookAt(0, 0, 0);
    ortho.updateMatrixWorld(true);

    // First frame measures once
    const nowSpy = vi.spyOn(performance, 'now');
    let t = 1000;
    nowSpy.mockImplementation(() => t);
    act(() => {
      latestFrameCallback?.({ camera: ortho, size: { width: 1200, height: 800 } }, 0.016);
    });
    traverseSpy.mockClear();
    commits = 0;

    // Next 60 frames simulate panning/zooming while paused (200ms apart > POLL_MS)
    const realT0 = Date.now();
    for (let i = 1; i <= 60; i++) {
      t += 200;
      ortho.zoom = 1 + i * 0.005;
      act(() => {
        latestFrameCallback?.({ camera: ortho, size: { width: 1200, height: 800 } }, 0.016);
      });
    }
    const wallMs = Date.now() - realT0;
    nowSpy.mockRestore();

    console.log(`[PERF] DimensionOverlay (60 paused ortho frames, 40 meshes): sceneTraverses=${traverseSpy.mock.calls.length}, commits=${commits}, wall=${wallMs.toFixed(2)}ms`);
    expect(traverseSpy).toHaveBeenCalledTimes(0);
  });
});

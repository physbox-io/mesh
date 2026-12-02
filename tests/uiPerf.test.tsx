// @vitest-environment jsdom
import React, { Profiler, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SceneNode } from '../src/types/scene';

// Mock heavy R3F / WebGL hook for RenderOnChange tests
const invalidateMock = vi.fn();
vi.mock('@react-three/fiber', () => ({
  useThree: (selector: (s: unknown) => unknown) =>
    selector({
      invalidate: invalidateMock,
      gl: { domElement: { parentElement: document.body } },
    }),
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
import { RenderOnChange } from '../src/components/scene/RenderOnChange';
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
});

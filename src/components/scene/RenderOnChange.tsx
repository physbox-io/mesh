import { useEffect } from 'react';
import { useThree } from '@react-three/fiber';
import { useStore, setPhysicsFrameListener } from '../../store/useStore';
import { useDentStore } from '../../store/dentStore';
import { useViewQuality } from '../../store/viewQualityStore';

/**
 * Asks for a frame whenever the picture may have changed, so a paused scene
 * can stop drawing.
 *
 * The Canvas renders on demand while the simulation is stopped (see
 * `frameloop` on the Canvas in App.tsx). Before that it drew every frame forever: shadow map,
 * scene, ambient occlusion and the axis legend, sixty-plus times a second over
 * a scene where nothing was moving. On demand, something has to say when a
 * frame is needed, and nearly everything that changes the picture passes
 * through one of five places: the scene store, the dent store, the Hi-Res
 * switch's store, a physics frame, or a pointer or key event on the page. The tools that write straight
 * into three objects mid-drag (sculpt, gizmo, measure) are all driven by
 * pointer events, so listening for those covers them without each one having
 * to remember.
 * OrbitControls asks for its own frames, damping included.
 *
 * Not every pointer or key event on the page, though: moving the mouse over
 * the sidebar or typing in a panel field drew full frames of a scene nothing
 * had touched. A pointer event counts when it is over the viewport, when a
 * button is held (a drag that has wandered off it), or while a keyboard
 * gesture or the measure tool is following the mouse; a key counts unless it
 * was typed into a field.
 */
export const RenderOnChange = () => {
  const invalidate = useThree((state) => state.invalidate);
  const viewport = useThree((state) => state.gl.domElement.parentElement);
  useEffect(() => {
    const ask = () => invalidate();
    // Track whether an active pointer drag originated inside the 3D viewport so
    // drags that wander outside the canvas keep rendering, while drags on sidebars,
    // panel resizers, or text selection outside the canvas do not spin the WebGL loop.
    let dragInViewport = false;
    const clearDrag = () => { dragInViewport = false; };
    const onPointer = (e: PointerEvent | WheelEvent) => {
      const target = e.target as Node | null;
      const inViewport = Boolean(viewport && target && viewport.contains(target));
      if (e.type === 'pointerdown') {
        dragInViewport = inViewport;
      } else if (e.type === 'pointerup') {
        const wasDrag = dragInViewport;
        dragInViewport = false;
        if (wasDrag) return invalidate();
      }
      if (e.buttons !== 0 && (dragInViewport || inViewport)) return invalidate();
      const s = useStore.getState();
      if (s.gestureStatus) return invalidate();
      if (
        inViewport && (
          s.measureMode ||
          s.paintMode ||
          s.sculptNodeId ||
          s.edgeRoundSession ||
          s.latticeNodeId
        )
      ) {
        return invalidate();
      }
      if (e.type === 'pointermove') return;
      if (inViewport) invalidate();
    };
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || target.isContentEditable)) return;
      invalidate();
    };
    // Only invalidate the WebGL canvas when visual/3D-relevant store state
    // changes; purely UI slices (isSettingsOpen, undoStack, gestureStatus,
    // scadCompileCount, machineTarget, etc.) do not alter the rendered frame.
    const visualChanged = (
      a: ReturnType<typeof useStore.getState>,
      b: ReturnType<typeof useStore.getState>,
    ) => (
      a.sceneGraph !== b.sceneGraph ||
      a.outgoingSceneGraph !== b.outgoingSceneGraph ||
      a.visibleShatteredBodies !== b.visibleShatteredBodies ||
      a.model !== b.model ||
      a.data !== b.data ||
      a.recompileId !== b.recompileId ||
      a.selectedNodeId !== b.selectedNodeId ||
      a.extraSelectedIds !== b.extraSelectedIds ||
      a.geomFocused !== b.geomFocused ||
      a.activeGeomIndex !== b.activeGeomIndex ||
      a.hiddenNodeIds !== b.hiddenNodeIds ||
      a.wireframe !== b.wireframe ||
      a.showEdges !== b.showEdges ||
      a.background !== b.background ||
      a.cameraView !== b.cameraView ||
      a.gridCellSizeMm !== b.gridCellSizeMm ||
      a.paintMode !== b.paintMode ||
      a.measureMode !== b.measureMode ||
      a.sculptNodeId !== b.sculptNodeId ||
      a.latticeNodeId !== b.latticeNodeId ||
      a.edgeRoundSession !== b.edgeRoundSession ||
      a.draggedNodeId !== b.draggedNodeId ||
      a.dragTarget !== b.dragTarget ||
      a.dfmEnabled !== b.dfmEnabled ||
      a.isPlaying !== b.isPlaying ||
      a.isLoaded !== b.isLoaded
    );
    const unsubscribe = useStore.subscribe((next, prev) => {
      if (visualChanged(next, prev)) ask();
    });
    const unsubscribeDents = useDentStore.subscribe(ask);
    const unsubscribeQuality = useViewQuality.subscribe(ask);
    setPhysicsFrameListener(ask);
    const pointerEvents = ['pointermove', 'pointerdown', 'pointerup', 'wheel'] as const;
    const keyEvents = ['keydown', 'keyup'] as const;
    for (const e of pointerEvents) window.addEventListener(e, onPointer, { passive: true });
    window.addEventListener('pointercancel', clearDrag, { passive: true });
    window.addEventListener('blur', clearDrag, { passive: true });
    for (const e of keyEvents) window.addEventListener(e, onKey, { passive: true });
    return () => {
      unsubscribe();
      unsubscribeDents();
      unsubscribeQuality();
      setPhysicsFrameListener(null);
      for (const e of pointerEvents) window.removeEventListener(e, onPointer);
      window.removeEventListener('pointercancel', clearDrag);
      window.removeEventListener('blur', clearDrag);
      for (const e of keyEvents) window.removeEventListener(e, onKey);
    };
  }, [invalidate, viewport]);
  return null;
};

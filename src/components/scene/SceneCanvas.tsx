import React, { useCallback, useMemo, useRef, useState, type ComponentRef, type RefObject } from 'react';
import { Canvas } from '@react-three/fiber';
import { Environment, Lightformer } from '@react-three/drei';
import { Bloom, EffectComposer, N8AO } from '@react-three/postprocessing';
import * as THREE from 'three';
import { useShallow } from 'zustand/react/shallow';
import { useStore, applyShatterPieces } from '../../store/useStore';
import { usePanels } from '../../store/panelsStore';
import { useDialogs } from '../../store/dialogStore';
import { useViewQuality } from '../../store/viewQualityStore';
import { useCapture } from '../../store/captureStore';
import { physicsGlobals } from '../../physicsGlobals';
import type { WeakSpot } from '../../utils/printAnalysis';
import { DEFAULT_EYE } from '../../utils/frameScene';
import { GLOW_THRESHOLD, sceneGlows } from '../../utils/geomGlow';
import { DropHandler } from '../DropHandler';
import { AxisLegendDrawer } from '../AxisLegendDrawer';
import { PhysicsLoop } from './PhysicsLoop';
import { RenderOnChange } from './RenderOnChange';
import { GridFadeFollowsCamera } from './GridFadeFollowsCamera';
import { GroundGrid } from './GroundGrid';
import { OriginGlow } from './OriginGlow';
import { KeyLight } from './KeyLight';
import { BodyToneMapping } from './BodyToneMapping';
import { StudioBackdrop } from './StudioBackdrop';
import { EnvironmentBackground } from './EnvironmentBackground';
import { SelectionOutline } from './SelectionOutline';
import { PathTracedView } from './PathTracedView';
import { MarqueeSelect } from './MarqueeSelect';
import { PulleyRopeMarkers } from './PulleyRopes';
import { ObjectGestureController } from './ObjectGestures';
import { TransformGizmo } from './TransformGizmo';
import { isGizmoBusy } from './gizmoBusy';
import { MeasureTool } from './MeasureTool';
import { DimensionOverlay } from './DimensionOverlay';
import { SectionCut } from './SectionCut';
import { EdgeRoundTool } from './EdgeRoundTool';
import { ReferenceImages } from './ReferenceImages';
import { WaterSurface } from './WaterSurface';
import { CenterOfGravityOverlay } from './CenterOfGravityOverlay';
import {
  PaintStrokeController, CameraController, DragInteractionController,
  SceneCapture, SceneVisuals,
  LatticeEditorLayer,
} from './SceneLayer';
import { installMeshBvh } from '../../utils/meshBvh';
import { EagerResizeObserver } from '../../utils/eagerResizeObserver';

const RESIZE = { scroll: true, debounce: { scroll: 50, resize: 50 }, polyfill: EagerResizeObserver as never };
const CANVAS_DPR: [number, number] = [1, 1.5];
const CANVAS_GL = { antialias: false, logarithmicDepthBuffer: true };
const STUDIO_BG_COLOR: [string] = ['#3a3d42'];
const LF_TOP_POS: [number, number, number] = [0, 5, 0];
const LF_TOP_SCALE: [number, number, number] = [8, 8, 1];
const LF_LEFT_POS: [number, number, number] = [-5, 1.5, 1];
const LF_LEFT_SCALE: [number, number, number] = [8, 2.5, 1];
const LF_RIGHT_POS: [number, number, number] = [5, 1, -1];
const LF_RIGHT_SCALE: [number, number, number] = [8, 2.5, 1];
const LF_BACK_POS: [number, number, number] = [0, 1, -5];
const LF_BACK_SCALE: [number, number, number] = [8, 2, 1];
const PAINT_CURSOR_STYLE = { cursor: 'crosshair' as const };

installMeshBvh();

/**
 * The pose the app opens in, before any scene has been framed. 45° of vertical
 * FOV at DEFAULT_EYE puts about 250 mm of world across the window — the size of
 * the parts made here — where it used to put 660 mm and draw everything at
 * roughly two fifths the size. See utils/frameScene.
 */
const CAMERA_CONFIG = { position: DEFAULT_EYE, fov: 45, near: 0.01, far: 1000 };

/**
 * Isolated studio environment & backdrop so selection or scene-graph updates
 * never re-reconcile the `<Environment>` cube map or its four `<Lightformer>`s.
 */
const StudioLighting = React.memo(function StudioLighting({ darkMode }: { darkMode: boolean }) {
  return (
    <>
      <StudioBackdrop darkMode={darkMode} />
      {/* A photo studio, built here rather than loaded: a broad softbox
          overhead, two strip lights either side and a dim grey room. It
          is where the shading comes from now — the diffuse light that
          wraps a body and the highlights that show a curved face is
          curved — so it runs well above the 0.12 the apartment HDR was
          held at. That HDR was also fetched from a CDN on every load.
          The ambient light under it was most of what the scene used to
          be lit by, and ambient lights every face the same, which is why
          a box read as three flat tints. It is kept only as a floor so
          nothing in a crevice goes fully black.
          background={false}: the room lights the bodies but is never
          drawn; the flat <color> above stays the backdrop. frames={1}
          (the default) renders the cube map once, not every frame. */}
      <Environment background={false} resolution={256} environmentIntensity={darkMode ? 0.7 : 0.8}>
        <color attach="background" args={STUDIO_BG_COLOR} />
        <Lightformer form="rect" intensity={2.5} position={LF_TOP_POS} rotation-x={Math.PI / 2} scale={LF_TOP_SCALE} />
        <Lightformer form="rect" intensity={1.6} position={LF_LEFT_POS} rotation-y={Math.PI / 2} scale={LF_LEFT_SCALE} />
        <Lightformer form="rect" intensity={1.0} position={LF_RIGHT_POS} rotation-y={-Math.PI / 2} scale={LF_RIGHT_SCALE} />
        <Lightformer form="rect" intensity={0.6} position={LF_BACK_POS} scale={LF_BACK_SCALE} />
      </Environment>
    </>
  );
});

/**
 * Isolated post-processing stack so clicking a body or dragging a slider never
 * re-renders `<EffectComposer>` unless `hiRes` or `glows` actually changes.
 */
const ScenePostProcessing = React.memo(function ScenePostProcessing() {
  const hiRes = useViewQuality((s) => s.hiRes);
  const composerRef = useRef<ComponentRef<typeof EffectComposer> | null>(null);
  const glows = useStore((s) => {
    const graph = applyShatterPieces(s.outgoingSceneGraph ?? s.sceneGraph, s.visibleShatteredBodies);
    return sceneGlows(graph?.nodes);
  });

  const setComposerRef = useCallback((instance: ComponentRef<typeof EffectComposer> | null) => {
    composerRef.current = instance;
    physicsGlobals._physics_composer = instance;
  }, []);

  return (
    <EffectComposer
      ref={setComposerRef}
      // MSAA on the composer's own target, which is where the scene is
      // drawn — the canvas's antialias flag only ever smoothed the
      // copy-out quad, so with this at 0 nothing in the viewport was
      // antialiased at all. The main cost of the Hi-Res switch.
      multisampling={hiRes ? 4 : 0}
      // The outline draws its selection mask between the composer's
      // passes and needs the renderer to leave the buffers alone;
      // the render pass still clears its own target.
      autoClear={false}
    >
      {/* No enableNormalPass. It drew the whole scene a second time
          every frame, and at full resolution N8AO never reads it: the
          shader samples `sceneNormal` only under HALFRES, and binds it
          to null otherwise (n8ao/dist/N8AO.js, the sceneNormal uniform),
          reconstructing normals from depth instead. A translucent halo
          on a curved body is a mesh drawn inside out, not missing
          normals — see "face winding" in CLAUDE.md. */}
      <N8AO
        aoRadius={0.35}
        intensity={0.8}
        distanceFalloff={1}
        color="black"
      />
      {/* The halo round a geom with `glow`, in linear light, before the
          tone mapping squeezes it. Only in a scene that has one. */}
      {glows && <Bloom mipmapBlur intensity={1.5} radius={0.78} luminanceThreshold={GLOW_THRESHOLD} luminanceSmoothing={0.12} />}
      {/* Tone maps the bodies only, not the backdrop, grid or floor
          shadow — see BodyToneMapping. Last in the chain so it sees
          AO's output in linear light. Hi-Res only. */}
      {hiRes && <BodyToneMapping />}
      {/* After the tone mapping, so the outline is the blue asked for.
          Kept mounted during clean captures so EffectComposer never tears
          down passes or recompiles WebGL shaders (which stalls SwiftShader);
          SCREENSHOT temporarily clears the outline selection instead. */}
      {hiRes && <SelectionOutline />}
    </EffectComposer>
  );
});

/**
 * Isolated scene-graph & simulation body layer so `selectedNodeId` and
 * `sceneGraph` edits never re-render `<SceneCanvas>`, `<StudioLighting>`,
 * `<EffectComposer>`, or the viewport controllers.
 */
const SceneContent = React.memo(function SceneContent({ darkMode }: { darkMode: boolean }) {
  const hiRes = useViewQuality((s) => s.hiRes);
  const {
    model, data, mujoco, recompileId, isPlaying,
    sceneGraph, selectedNodeId, setSelectedNodeId, background,
    shatteredBodies, outgoingGraph, dfmEnabled,
  } = useStore(useShallow((s) => ({
    model: s.model, data: s.data, mujoco: s.mujoco, recompileId: s.recompileId,
    isPlaying: s.isPlaying,
    sceneGraph: s.sceneGraph, selectedNodeId: s.selectedNodeId, setSelectedNodeId: s.setSelectedNodeId,
    background: s.background,
    shatteredBodies: s.visibleShatteredBodies,
    outgoingGraph: s.outgoingSceneGraph,
    dfmEnabled: s.dfmEnabled,
  })));
  const effectiveGraph = useMemo(
    () => applyShatterPieces(outgoingGraph ?? sceneGraph, shatteredBodies),
    [outgoingGraph, sceneGraph, shatteredBodies],
  );
  const [weakSpotEntry, setWeakSpotEntry] = useState<{ spot: WeakSpot; graph: typeof sceneGraph } | null>(null);
  const activeWeakSpot = dfmEnabled && weakSpotEntry?.graph === sceneGraph ? weakSpotEntry.spot : null;
  const setActiveWeakSpot = useCallback(
    (spot: WeakSpot | null) => setWeakSpotEntry(spot ? { spot, graph: sceneGraph } : null),
    [sceneGraph],
  );

  return (
    <>
      <KeyLight darkMode={darkMode} hiRes={hiRes} nodes={sceneGraph.nodes} background={background} />
      {model && data && mujoco && (
        <PhysicsLoop
          key={`loop-${recompileId}`}
          model={model}
          data={data}
          mujoco={mujoco}
          isPlaying={isPlaying}
        />
      )}
      {/* Outside the compile-keyed visuals on purpose: a lattice edit
          recompiles, and the editor must outlive its own commits. */}
      <LatticeEditorLayer model={model} data={data} mujoco={mujoco} />
      {model && data && mujoco && (
        /* Not keyed on recompileId any more. Remounting on every
           rebuild threw away and rebuilt every geometry in the scene —
           each mesh's buffers and normals — for a colour change, and
           tore the sculpt tools down after each of their own strokes.
           The geoms re-read their ids and poses from the new model. */
        <SceneVisuals
          model={model}
          data={data}
          mujoco={mujoco}
          sceneGraph={effectiveGraph}
          selectedNodeId={selectedNodeId}
          setSelectedNodeId={setSelectedNodeId}
          activeWeakSpot={activeWeakSpot}
          setActiveWeakSpot={setActiveWeakSpot}
        />
      )}

      {/* Rope markers rendered in raw world space (no coordinate system rotation) */}
      <PulleyRopeMarkers
        sceneGraph={sceneGraph}
        selectedNodeId={selectedNodeId}
        setSelectedNodeId={setSelectedNodeId}
      />
    </>
  );
});

/**
 * Editor handles hidden during a clean screenshot (see captureStore).
 * Subscribes to `useCapture` in its own component so toggling `clean` never
 * re-renders `SceneCanvas` or rebuilds `<EffectComposer>` passes.
 */
function EditorOverlays() {
  const cleanCapture = useCapture((s) => s.clean);
  if (cleanCapture) return null;
  return (
    <>
      <TransformGizmo />
      <MeasureTool />
      <DimensionOverlay />
      <CenterOfGravityOverlay />
      <EdgeRoundTool />
    </>
  );
}

/**
 * The R3F canvas: lights, floor, the physics loop, the bodies, every viewport
 * tool and the post-processing. `threeSceneRef` is handed the three.js scene
 * for the mesh exports; `axisCanvasRef` is the HTML overlay the axis legend
 * draws into.
 */
export const SceneCanvas = React.memo(function SceneCanvas({ threeSceneRef, axisCanvasRef, darkMode, onImportSceneJson }: {
  threeSceneRef: RefObject<THREE.Scene | null>;
  axisCanvasRef: RefObject<HTMLCanvasElement | null>;
  darkMode: boolean;
  onImportSceneJson: (text: string, fileName: string, dropped: boolean) => void;
}) {
  const pathTrace = useViewQuality((s) => s.pathTrace);
  const openStlImport = usePanels((s) => s.openStlImport);
  const openImageImport = usePanels((s) => s.openImageImport);
  const openProfileImport = usePanels((s) => s.openProfileImport);
  const showNotice = useDialogs((s) => s.showNotice);
  const {
    isPlaying, paintMode, gridCellSizeMm,
    setSelectedNodeId, addComponent,
    background, cameraView,
  } = useStore(useShallow((s) => ({
    isPlaying: s.isPlaying, paintMode: s.paintMode, gridCellSizeMm: s.gridCellSizeMm,
    setSelectedNodeId: s.setSelectedNodeId, addComponent: s.addComponent,
    background: s.background, cameraView: s.cameraView,
  })));

  /*
   * A click on a gizmo handle is a click on a mesh with no R3F handlers, so R3F
   * reports it as a miss — and clearing the selection here would take the gizmo
   * away underneath the drag that is using it.
   */
  const handlePointerMissed = useCallback(() => {
    if (isGizmoBusy()) return;
    setSelectedNodeId(null);
  }, [setSelectedNodeId]);

  // A part dropped on the canvas goes under the selected body, like a clicked
  // one. Read at drop time rather than bound to the selection, so the drop
  // listeners are not torn down and re-added on every selection change.
  const addComponentUnderSelection = useCallback(
    (type: Parameters<typeof addComponent>[0], pos: [number, number, number]) => {
      addComponent(type, pos, useStore.getState().selectedNodeId);
    },
    [addComponent],
  );

  const handleUnsupportedDrop = useCallback(
    (msg: string) => showNotice('Unsupported file', msg, 'amber'),
    [showNotice],
  );

  const handleCreated = useCallback((state: { gl: THREE.WebGLRenderer; scene: THREE.Scene; camera: THREE.Camera }) => {
    physicsGlobals._physics_gl = state.gl;
    // The scene and camera as well as the renderer, so a screenshot
    // can draw a frame rather than read whatever the canvas last
    // happened to hold — see SCREENSHOT in useMCPBridge.
    physicsGlobals._physics_scene = state.scene;
    physicsGlobals._physics_camera = state.camera;
    const canvas = state.gl.domElement;
    // Without this, a lost WebGL context (GPU driver hiccup, memory
    // pressure, etc.) leaves the canvas permanently blank with no way
    // to recover in-app — preventDefault() tells the browser to try
    // restoring the context instead of abandoning it.
    canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      console.error('[Physics] WebGL context lost — attempting recovery');
    });
    canvas.addEventListener('webglcontextrestored', () => {
      console.warn('[Physics] WebGL context restored — forcing scene recompile to redraw');
      useStore.getState().recompile(useStore.getState().sceneGraph, undefined, false, true);
    });
  }, []);

  return (
    <Canvas
      camera={CAMERA_CONFIG}
      // Every frame while the simulation runs, and only when asked while
      // it is stopped — see RenderOnChange.
      frameloop={isPlaying ? 'always' : 'demand'}
      // Plain PCF: 'soft' asks for PCFSoftShadowMap, which three r184 has
      // deprecated and quietly swaps for PCF anyway, with a warning.
      shadows="percentage"
      // Capped at 1.5: on a 2x display every pass below (shadow, scene,
      // ambient occlusion) ran at four times the pixels of a 1x one.
      dpr={CANVAS_DPR}
      onPointerMissed={handlePointerMissed}
      style={paintMode ? PAINT_CURSOR_STYLE : undefined}
      // antialias off: the scene is drawn into the composer's own target,
      // which is not multisampled, so the canvas's MSAA only ever smoothed
      // the one full-screen quad the composer copies out. No
      // preserveDrawingBuffer either: its one reader, the MCP screenshot,
      // draws a frame immediately before reading the canvas.
      gl={CANVAS_GL}
      // Measured as soon as it mounts, not when the browser next reports a
      // size: a background tab gets no reports, and its canvas (and renderer)
      // was never made, so an MCP screenshot of it could not be taken.
      resize={RESIZE}
      onCreated={handleCreated}
    >
      <SceneCapture sceneRef={threeSceneRef} />
      <RenderOnChange />
      <DropHandler addComponent={addComponentUnderSelection} onImportFile={openStlImport} onImportImageFile={openImageImport} onImportProfileFile={openProfileImport} onImportSceneJson={onImportSceneJson} onUnsupportedDrop={handleUnsupportedDrop} />
      {background === 'studio' ? (
        <StudioLighting darkMode={darkMode} />
      ) : (
        <EnvironmentBackground preset={background} />
      )}
      <ambientLight intensity={0.08} />
      {/* Double-sided: drei's Grid defaults to BackSide, so the graph
          paper vanished the moment the camera dropped below the floor —
          which it does whenever you orbit under a part to look at its
          underside, and losing the ground is losing the only reference
          for where the part is.
          Hidden in perspective view when a realistic render background is
          active (which provides its own true-scale ground/tabletop), while
          still drawn in the orthographic Top / Front / Side drawing views. */}
      {(background === 'studio' || cameraView !== 'perspective') && (
        <>
          <GroundGrid cellSizeMm={gridCellSizeMm} darkMode={darkMode} />
          <GridFadeFollowsCamera />
        </>
      )}
      {background === 'studio' && <OriginGlow darkMode={darkMode} cellSizeMm={gridCellSizeMm} />}

      <SceneContent darkMode={darkMode} />

      <ReferenceImages />
      <WaterSurface darkMode={darkMode} />

      <AxisLegendDrawer externalRef={axisCanvasRef} />
      <CameraController />
      <DragInteractionController />
      <PaintStrokeController />
      <ObjectGestureController />
      {/* A clean screenshot (see captureStore) draws none of the editor's handles. */}
      <EditorOverlays />
      <SectionCut />

      {/* Subtle contact-shadow AO — reads as "more depth", not a style
          change. The composer takes over the render loop from r3f, so a
          screenshot has to render through it too (see composerRef,
          _physics_composer, and SCREENSHOT in useMCPBridge) or it would
          silently capture a frame with no AO applied. */}
      <ScenePostProcessing />
      {/* Draws over the composer's frame, so it comes after it. */}
      {pathTrace && <PathTracedView background={darkMode ? '#0b0f19' : '#f8fafc'} />}
      <MarqueeSelect />
    </Canvas>
  );
});

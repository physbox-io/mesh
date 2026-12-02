/**
 * The 3D scene layer.
 *
 * Extracted from App.tsx unchanged: the geom renderers, the controllers that
 * own camera and pointer behaviour inside the canvas, and the paint-stroke flag
 * they share. Everything here runs inside the R3F canvas and talks to MuJoCo
 * through the store rather than through props from App.
 */
import React, { useRef, useMemo, useState, useEffect, useLayoutEffect } from 'react';
import { useFrame, useThree, type ThreeEvent } from '@react-three/fiber';
import { OrbitControls, OrthographicCamera } from '@react-three/drei';
import * as THREE from 'three';
import { bodyColor } from '../../utils/bodyColor';
import { glowIntensity } from '../../utils/geomGlow';
import { registerLiveCamera } from '../../utils/liveCamera';
import { DEFAULT_EYE, DEFAULT_TARGET_Y, drawnContentBounds, framingForBounds, sceneContentBounds } from '../../utils/frameScene';
import { isDrawingView, orthoFraming, ORTHO_STANDOFF, SQUARE_TO_VIEW, VIEW_AXES } from '../../utils/cameraViews';
import { useCapture } from '../../store/captureStore';
import { useStore } from '../../store/useStore';
import { useOrbitEnable } from './useOrbitEnable';
import { isGizmoBusy } from './gizmoBusy';
import { CsgNegativeGhosts } from './CsgGhosts';
import { FeatureEdges } from './FeatureEdges';
import { EDGE_THRESHOLD_MESH, EDGE_THRESHOLD_PRIMITIVE, wedgeGeometry } from './edgeView';
import { dentKey, useDentStore } from '../../store/dentStore';
import { useViewQuality } from '../../store/viewQualityStore';
import { PulleyRopesRenderer } from './PulleyRopes';
import { FlexureLeaves } from './FlexureLeaves';
import { ClothLayer } from './ClothLayer';
import SculptSurface from '../SculptSurface';
import LatticeSurface from '../LatticeSurface';
import { PrintAnalysisOverlay } from '../PrintAnalysisOverlay';
import { DfmHeatmap } from './DfmHeatmap';
import { useCoarsePointer } from '../../hooks/useCoarsePointer';
import { useVertexPaint } from '../../hooks/useVertexPaint';
import {
  buildMeshPaintGeometry, buildPaintGeometry, colorsForCopy, compositePaintLayers,
  isPaintable, paintArgsFromSize, paintMeshResolution, paintResolution,
  paintSurfacePositionsZup, transferPaintLayer, type PaintLayer,
} from '../../utils/vertexPaint';
import { sampleCatmullRom } from '../../utils/geom';
import { resolveCsgGeoms } from '../../utils/csg';
import { badlyMadeProfileOf, geomSizeScale } from '../../utils/imperfection';
import { isJoinBlob } from '../../utils/joinMaterials';
import { facesWatertight } from '../../utils/sculptMesh';
import { creasedGeometry } from '../../utils/creasedNormals';
import { cachedTexturedSurface, geomHalfLen } from '../../utils/geomSurface';
import { requestTexturedSurface } from '../../utils/textureClient';
import type { TexturedSurface } from '../../utils/surfaceTexture';
import type { GeomType, SceneGraph, SceneNode } from '../../types/scene';
import type { WeakSpot } from '../../utils/printAnalysis';
import type { DataMirror, FrameFlagWindow, ModelMirror, MujocoShim, RenderGeom } from '../../types/sceneLayer';
import { getNodeWorldPos } from '../../utils/sceneTree';

type OrbitControlsImpl = React.ComponentRef<typeof OrbitControls>;

const NOOP_RAYCAST = () => null;

/**
 * Ends a paint stroke wherever it is let go.
 *
 * A stroke starts on a body's own pointerdown, but it can end anywhere — over
 * empty space, over a panel, or outside the window entirely. Left open it would
 * keep colouring every body the cursor merely passed over, with the camera
 * still frozen from when the stroke began.
 */

/** Select Multiple is on and something is already selected: a click adds to it. */
const addsToSelection = () => {
  const { multiSelectMode, selectedNodeId } = useStore.getState();
  return multiSelectMode && !!selectedNodeId;
};

export const PaintStrokeController = () => {
  const paintMode = useStore(state => state.paintMode);
  const setOrbitEnabled = useOrbitEnable();

  useEffect(() => {
    const end = () => {
      if (!paintStrokeActive) return;
      paintStrokeActive = false;
      setOrbitEnabled(true);
    };
    // Leaving paint mode mid-stroke is the same as letting go of it.
    if (!paintMode) end();

    window.addEventListener('pointerup', end);
    window.addEventListener('pointercancel', end);
    // A window that loses focus mid-stroke never sees the pointerup, and the
    // camera would stay dead with nothing on screen explaining why.
    window.addEventListener('blur', end);
    return () => {
      window.removeEventListener('pointerup', end);
      window.removeEventListener('pointercancel', end);
      window.removeEventListener('blur', end);
      end();
    };
  }, [paintMode, setOrbitEnabled]);

  return null;
};

/**
 * Let go of whatever an orbit or pan was still coasting with.
 *
 * With damping on, the controls keep turning the camera for a while after the
 * pointer lets go, and that carries straight through a new pose: click Front
 * just after an orbit and the view lands square, then drifts off it — which
 * also hides the Dims, as they only draw square to the view. One undamped
 * update spends the leftover in a single step; the pose set after it wins.
 */
function dropMomentum(controls: OrbitControlsImpl) {
  const damping = controls.enableDamping;
  controls.enableDamping = false;
  controls.update();
  controls.enableDamping = damping;
}

export const CameraController = () => {
  const camera = useThree((state) => state.camera);
  const cameraView = useStore(state => state.cameraView);
  const drawing = isDrawingView(cameraView);
  // Loading a preset asks for the starting view back. See cameraResetToken:
  // the view someone has orbited to is still `perspective`, so the state alone
  // never changes and this effect would never re-run.
  const cameraResetToken = useStore(state => state.cameraResetToken);
  const controlsRef = useRef<OrbitControlsImpl>(null);
  const getSize = useThree((state) => state.get);
  /*
   * Where a flat view left off when it was orbited out of. Orbiting off Top,
   * Front or Side is asking for the free view, so letting go of the drag puts
   * the perspective camera back — looking the same way, at the same point, at
   * the same scale — instead of leaving an orthographic camera tilted at an
   * angle no drawing view has. Read once, by the effect below, after the swap.
   */
  const handoff = useRef<{ target: THREE.Vector3; direction: THREE.Vector3; height: number } | null>(null);
  const leaveFlatView = () => {
    const store = useStore.getState();
    const controls = controlsRef.current;
    const live = getSize().camera as THREE.OrthographicCamera;
    if (!isDrawingView(store.cameraView) || !store.cameraOffAxis || !controls || !live.isOrthographicCamera) return;
    handoff.current = {
      target: controls.target.clone(),
      direction: live.getWorldDirection(new THREE.Vector3()),
      height: Math.max(1, getSize().size.height) / live.zoom,
    };
    store.setCameraView('perspective');
  };

  useEffect(() => {
    // The drawing views swap in an orthographic camera (below), and for one
    // render this effect still sees the camera being swapped out. Posing that
    // one would only leave the perspective camera somewhere odd for later.
    // Written through R3F's `get()`, like the near-plane effect below: the
    // camera captured in render is not ours to modify. `camera` stays a
    // dependency so the swap re-runs this.
    const live = getSize().camera;
    const ortho = (live as THREE.OrthographicCamera).isOrthographicCamera === true;
    if (drawing !== ortho) return;
    if (controlsRef.current) dropMomentum(controlsRef.current);
    if (drawing) {
      // Square to the view, at the content's centre as drawn, sized to fit it — the
      // same 160 mm default scale as the perspective view, and the same
      // backing off for a bigger scene. See utils/cameraViews.
      const { width, height } = getSize().size;
      const nodes = useStore.getState().sceneGraph.nodes;
      const framing = orthoFraming(
        drawnContentBounds(getSize().scene, nodes) ?? sceneContentBounds(nodes),
        cameraView,
        height > 0 ? width / height : 1,
      );
      const { forward, up } = VIEW_AXES[cameraView];
      const [tx, ty, tz] = framing.target;
      const target = new THREE.Vector3(tx, tz, -ty);
      live.up.set(up[0], up[2], -up[1]);
      live.position.set(
        tx - forward[0] * ORTHO_STANDOFF,
        tz - forward[2] * ORTHO_STANDOFF,
        -(ty - forward[1] * ORTHO_STANDOFF),
      );
      live.lookAt(target);
      (live as THREE.OrthographicCamera).zoom = Math.max(1, height) / framing.height;
      if (controlsRef.current) {
        controlsRef.current.target.copy(target);
        controlsRef.current.update();
      }
    } else if (handoff.current) {
      // Back out of a flat view where it was left: far enough back along the
      // same line of sight that the part is drawn the size it just was.
      const { target, direction, height } = handoff.current;
      handoff.current = null;
      const fov = (live as THREE.PerspectiveCamera).fov ?? 50;
      const distance = height / (2 * Math.tan((fov * Math.PI) / 360));
      live.up.set(0, 1, 0);
      live.position.copy(target).addScaledVector(direction, -distance);
      live.lookAt(target);
      if (controlsRef.current) {
        controlsRef.current.target.copy(target);
        controlsRef.current.update();
      }
    } else {
      // Frame the whole scene at the default 160 mm scale, backing off if the
      // scene grew (e.g. after adding a slip-cast mold + split-case kit).
      const { width, height } = getSize().size;
      const nodes = useStore.getState().sceneGraph.nodes;
      const bounds = drawnContentBounds(getSize().scene, nodes) ?? sceneContentBounds(nodes);
      const framing = bounds ? framingForBounds(bounds, height > 0 ? width / height : 1) : null;
      live.up.set(0, 1, 0);
      if (framing) {
        const [px, py, pz] = framing.position;
        const [tx, ty, tz] = framing.target;
        live.position.set(px, pz, -py);
        live.lookAt(tx, tz, -ty);
        if (controlsRef.current) {
          controlsRef.current.target.set(tx, tz, -ty);
          controlsRef.current.update();
        }
      } else {
        live.position.set(...DEFAULT_EYE);
        live.lookAt(0, DEFAULT_TARGET_Y, 0);
        if (controlsRef.current) {
          controlsRef.current.target.set(0, DEFAULT_TARGET_Y, 0);
          controlsRef.current.update();
        }
      }
    }
    (live as THREE.PerspectiveCamera | THREE.OrthographicCamera).updateProjectionMatrix();
  }, [cameraView, drawing, cameraResetToken, camera, getSize]);

  // Explicit pose from the MCP SET_CAMERA bridge command. The store held this
  // field (and GET_CAMERA reported it) but nothing ever applied it to the
  // actual camera. Values are MuJoCo world space; convert Z-up→Y-up here:
  // (x, y, z) → (x, z, -y).
  const cameraOverride = useStore(state => state.cameraOverride);
  useEffect(() => {
    if (!cameraOverride) return;
    const [px, py, pz] = cameraOverride.position;
    const [tx, ty, tz] = cameraOverride.target;
    if (controlsRef.current) dropMomentum(controlsRef.current);
    camera.up.set(0, 1, 0);
    camera.position.set(px, pz, -py);
    if (controlsRef.current) {
      controlsRef.current.target.set(tx, tz, -ty);
      controlsRef.current.update();
    } else {
      camera.lookAt(tx, tz, -ty);
    }
    camera.updateProjectionMatrix();
  }, [cameraOverride, camera]);

  // Whether the camera is still square to the drawing view it was put in. A
  // flag in the store rather than a check in the button, because the button
  // lives outside the canvas and only hears about a change, never a frame.
  const lookDirection = useMemo(() => new THREE.Vector3(), []);
  useFrame(({ camera: live }) => {
    const store = useStore.getState();
    let off = false;
    if (isDrawingView(store.cameraView)) {
      const { forward } = VIEW_AXES[store.cameraView];
      live.getWorldDirection(lookDirection);
      off = (lookDirection.x * forward[0] + lookDirection.y * forward[2] - lookDirection.z * forward[1]) < SQUARE_TO_VIEW;
    }
    if (off !== store.cameraOffAxis) store.setCameraOffAxis(off);
  });

  const draggedNodeId = useStore((state) => state.draggedNodeId);
  /*
   * How close the camera may come, and where the near plane sits.
   *
   * 1 mm, everywhere. The limit used to be 20 mm outside lattice mode, which
   * on a 10 mm part is a wall one part-width away: the dolly is
   * multiplicative, so each wheel step crept less and less toward that wall
   * and zooming seemed to run out. The near plane follows at half the limit —
   * further out than the closest orbit distance it would clip the model away
   * just as you reached it — and the logarithmic depth buffer (SceneCanvas)
   * keeps a near plane that close from costing precision at a distance.
   */
  const minDistance = 0.001;
  // Read through R3F's `get()` rather than the camera captured in render, the
  // same way useOrbitEnable does: this writes to the live camera object, and a
  // value taken during render is not ours to modify.
  const getThree = useThree((state) => state.get);
  useEffect(() => {
    const perspective = getThree().camera as THREE.PerspectiveCamera;
    // An orthographic view keeps its own near plane: it stands well back.
    if (!perspective.isPerspectiveCamera) return;
    const near = Math.min(0.01, minDistance / 2);
    if (perspective.near === near) return;
    perspective.near = near;
    perspective.updateProjectionMatrix();
  }, [getThree, minDistance, camera]);
  /*
   * Hand the live camera and orbit target to the MCP bridge.
   *
   * utils/liveCamera.ts was written for exactly this and its registration was
   * never called from anywhere, so physics_get_camera has always answered
   * without a position or a target — while documenting that it returns both.
   * An agent asking where the camera is pointing got nothing back and no error,
   * which is the least useful of the possible answers.
   *
   * References, not snapshots: OrbitControls mutates these in place as a person
   * drags, so a read at any later moment reflects the view actually on screen.
   */
  // The controls are rendered right here, so their ref is set by the time
  // this effect runs; drei makes a new instance per camera, hence the dep.
  useEffect(() => {
    if (controlsRef.current) registerLiveCamera(camera, controlsRef.current.target);
  }, [camera]);

  return (
    <>
      {/* The drawing views. drei makes this the default camera while it is
          mounted and hands the perspective one back when it unmounts; the
          controls follow whichever is the default. Its frustum is the canvas
          in pixels, so `zoom` is pixels per metre. */}
      {drawing && <OrthographicCamera makeDefault near={0.001} far={1000} />}
      <OrbitControls enabled={draggedNodeId === null} ref={controlsRef} onEnd={leaveFlatView} makeDefault enableDamping dampingFactor={0.1} minDistance={minDistance} zoomToCursor mouseButtons={{ LEFT: 99 as THREE.MOUSE, MIDDLE: THREE.MOUSE.PAN, RIGHT: THREE.MOUSE.ROTATE }} />
    </>
  );
};

// Tessellation of the curved primitives, by the Hi-Res switch. At 32 sides a
// cylinder's facets were plain to see on a part filling the viewport, and a
// capsule at 16 sides with 4 cap rings read as a polygon; Hi-Res roughly
// triples the triangles to fix that, which matters in a scene of hundreds of
// spheres. The surface and its edge overlay below share these, so the
// overlay's feature edges land on the drawn facets.
const HI_RES_SEGMENTS = { radial: 64, sphereWidth: 64, sphereHeight: 48, capsuleCap: 12, capsuleRadial: 64 };
const LO_RES_SEGMENTS = { radial: 32, sphereWidth: 32, sphereHeight: 32, capsuleCap: 4, capsuleRadial: 16 };

export const WedgeGeometry = ({ width = 2.0, depth = 1.0, height = 0.5 }: { width: number; depth: number; height: number }) => {
  const vertices = useMemo(() => {
    const halfW = width / 2;
    const halfD = depth / 2;

    // Three.js Y-up space (Y = UP, Z = DEPTH, X = RIGHT):
    return new Float32Array([
      -halfW, height, -halfD, // 0: back-left top
      -halfW, height,  halfD, // 1: back-right top
       halfW, 0,      -halfD, // 2: toe-left bottom
       halfW, 0,       halfD, // 3: toe-right bottom
      -halfW, 0,      -halfD, // 4: back-left bottom
      -halfW, 0,       halfD, // 5: back-right bottom
    ]);
  }, [width, depth, height]);

  const indices = useMemo(() => {
    // Must match generateWedgeMeshData's faces exactly — this is the render copy
    // of the same prism, and computeVertexNormals() below derives its normals
    // from this winding.
    return new Uint16Array([
      0, 1, 3,  0, 3, 2, // Slanted top face
      4, 2, 3,  4, 3, 5, // Bottom flat face
      4, 5, 1,  4, 1, 0, // Back vertical wall
      4, 0, 2,           // Front triangle side (y = -halfD)
      5, 3, 1            // Back triangle side (y = +halfD)
    ]);
  }, []);

  const geomRef = useRef<THREE.BufferGeometry>(null);
  useEffect(() => {
    if (geomRef.current) {
      geomRef.current.computeVertexNormals();
    }
  }, [vertices]);

  return (
    <bufferGeometry ref={geomRef}>
      <bufferAttribute
        attach="attributes-position"
        args={[vertices, 3]}
      />
      <bufferAttribute
        attach="index"
        args={[indices, 1]}
      />
    </bufferGeometry>
  );
};


/**
 * Whether a paint stroke is currently down.
 *
 * Module scope rather than store state on purpose: every geom in the scene
 * needs to see it, it changes twice per stroke, and nothing renders from it —
 * putting it in the store would re-render every body in the viewport at the
 * start and end of every stroke to no visible effect. PaintStrokeController
 * owns clearing it.
 */
let paintStrokeActive = false;

const beginPaintStroke = () => { paintStrokeActive = true; };

// Dynamic Geom Renderer
/**
 * Turns a click on a body into a spot a cut can be put: a point on its surface
 * and the outward normal there, both in the body's own frame.
 *
 * Three conversions, none of them optional. The event is in Three's world
 * space, which is Y-up where every geom is written Z-up; the hit is in WORLD
 * space where a geom's `pos` is body-local; and the face normal is in the
 * object's own geometry space, which for an instanced or transformed mesh is
 * not the body's. Getting any of them wrong puts the hole on the wrong face
 * without complaining.
 */
function publishCutSpot(nodeId: string, event: ThreeEvent<MouseEvent>) {
  const point: THREE.Vector3 | undefined = event?.point;
  const object: THREE.Object3D | undefined = event?.object;
  if (!point || !object) return;

  const normalWorld = new THREE.Vector3(0, 1, 0);
  if (event.face?.normal) {
    normalWorld.copy(event.face.normal)
      .applyNormalMatrix(new THREE.Matrix3().getNormalMatrix(object.matrixWorld))
      .normalize();
  } else {
    // No face on the hit — a point or line — so fall back to facing the camera,
    // which is at least the surface you can see.
    normalWorld.copy(event.ray?.direction ?? new THREE.Vector3(0, 0, -1)).negate().normalize();
  }

  // Three (Y-up) -> MuJoCo (Z-up), for the point and the direction alike.
  const toMujoco = (v: THREE.Vector3) => new THREE.Vector3(v.x, -v.z, v.y);
  const hit = toMujoco(point);
  const normal = toMujoco(normalWorld).normalize();

  // Out of world space and into the body's. The body's pose comes from the
  // model rather than the node, because a simulated body is wherever MuJoCo has
  // put it, not where it was authored.
  const state = useStore.getState();
  const model = state.model as ModelMirror | null;
  const data = state.data as DataMirror | null;
  const mujoco = state.mujoco as MujocoShim | null;
  if (model && data && mujoco) {
    try {
      const bodyId = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_BODY.value, nodeId);
      if (bodyId >= 0) {
        const o = bodyId * 3;
        const m = bodyId * 9;
        const rotation = new THREE.Matrix3().set(
          data.xmat[m], data.xmat[m + 1], data.xmat[m + 2],
          data.xmat[m + 3], data.xmat[m + 4], data.xmat[m + 5],
          data.xmat[m + 6], data.xmat[m + 7], data.xmat[m + 8],
        ).transpose();
        hit.sub(new THREE.Vector3(data.xpos[o], data.xpos[o + 1], data.xpos[o + 2])).applyMatrix3(rotation);
        normal.applyMatrix3(rotation).normalize();
      }
    } catch {
      // A model mid-rebuild: better no spot than one in the wrong frame.
      return;
    }
  }
  state.setCutSpot({ nodeId, at: hit.toArray(), normal: normal.toArray() });
}

interface DynamicGeomProps {
  /** The owning body. Absent for a geom the model has but the scene graph does not. */
  nodeId?: string;
  /** Explicit MuJoCo body name to pull during Play-mode drag (e.g. a composite rope segment `rope_B12`). */
  dragBodyName?: string;
  name: string;
  type: GeomType;
  color?: number[];
  mujoco: MujocoShim;
  model: ModelMirror;
  data: DataMirror;
  /** The owning body, looked up once by the parent — see SceneVisuals. */
  node?: SceneNode | null;
  /** Picked, or brought along by a Shift-click. */
  isSelected: boolean;
  setSelectedNodeId: (id: string | null) => void;
  vertices?: number[];
  faces?: number[];
  dynamic?: boolean;
  providedGeomId?: number;
  staticBody?: boolean;
}

/** Z-up (MuJoCo) vertices to Y-up (three.js): the inverse of mjcf.ts's (x,y,z) to (x,-z,y). */
function zupToYup(v: ArrayLike<number>): Float32Array {
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i += 3) {
    out[i] = v[i];
    out[i + 1] = v[i + 2];
    out[i + 2] = -v[i + 1];
  }
  return out;
}

/*
 * Memoised, and handed its node and selection by the parent rather than
 * selecting them itself. Each geom used to walk the whole scene graph inside a
 * store selector, and zustand runs every selector on every write to the store,
 * so a scene of G geoms and N nodes did G tree walks per write — per pointer
 * move while dragging. Now the parent indexes the graph once per change.
 */
export const DynamicGeom = React.memo(function DynamicGeom({ nodeId, dragBodyName, name, type, color, mujoco, model, data, node = null, isSelected, setSelectedNodeId, vertices, faces, dynamic: isDynamic, providedGeomId, staticBody }: DynamicGeomProps) {
  const meshRef = useRef<THREE.Group>(null);
  // Which geom of its body this group draws: SelectionOutline outlines just
  // the picked one when a geom, not the body, was chosen in the hierarchy.
  // A member's far half after a break (`<geom>~2`) counts as the member.
  const geomTag = useMemo(() => ({ geomName: name.replace(/~2$/, '') }), [name]);
  
  const geomId = useMemo(() => {
    if (providedGeomId !== undefined) return providedGeomId;
    if (!model || !mujoco) return -1;
    const id = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_GEOM.value, name);
    return id;
  }, [providedGeomId, model, mujoco, name]);

  const hiRes = useViewQuality(s => s.hiRes);
  const segments = hiRes ? HI_RES_SEGMENTS : LO_RES_SEGMENTS;
  const geometryArgs = useMemo(() => {
    if (geomId === -1 || !model) return [];
    try {
      const ngeom = model.ngeom;
      if (geomId >= ngeom) return [];

      const r = model.geom_size[geomId * 3];
      const hl = model.geom_size[geomId * 3 + 1];
      const hz = model.geom_size[geomId * 3 + 2];
      
      if (type === 'sphere') return [r, segments.sphereWidth, segments.sphereHeight];
      if (type === 'box') return [r * 2, hl * 2, hz * 2];
      if (type === 'capsule') return [r, hl * 2, segments.capsuleCap, segments.capsuleRadial];
      if (type === 'cylinder') return [r, hl];
      if (type === 'ellipsoid') return [r, hl, hz];
      return [r];
    } catch (e) {
      console.error(`[DynamicGeom ${name}] geometryArgs Error:`, e);
      return [];
    }
  }, [geomId, type, model, name, segments]);

  const rotationMatrix = useMemo(() => new THREE.Matrix4(), []);

  // A geom's rgba carries an alpha, and until now every material dropped it and
  // drew fully opaque. A jar authored at 0.35 alpha then hides the very thing it
  // exists to contain — a glass jar rendered as a solid white tub with whatever
  // was inside it sealed invisibly away. depthWrite goes off with it, so what
  // sits behind a translucent geom still reaches the frame buffer instead of
  // being depth-rejected, and two coplanar translucent faces blend rather than
  // z-fighting into stripes.
  // Defaulted, not indexed blind: this hook runs for every geom, including the
  // ones the early returns below drop, and a geom without an rgba would take
  // the whole canvas down with it.
  const alpha = color?.[3] ?? 1;
  const wireframe = useStore(state => state.wireframe);
  const showEdges = useStore(state => state.showEdges);

  // --- Painting -------------------------------------------------------------
  // A geom holds paint on its vertices, so it has to be drawn from a surface
  // dense enough to carry it (see utils/vertexPaint). That denser surface is
  // built while the brush is out, and kept from then on by anything that has
  // been painted — a body nobody has painted goes straight back to six quads
  // the moment the brush is put down.
  const paintMode = useStore(state => state.paintMode);
  const geomEntry = useMemo(
    () => node?.geoms?.find((g) => g.name === name),
    [node, name]
  );
  // --- Surface patterns -----------------------------------------------------
  // A geom with patterns on its faces is drawn from the patterned mesh (see
  // utils/geomSurface) once the worker has built it, and as authored until
  // then. The last one built stays up while the next is on its way, so editing
  // a pattern does not flash the bare face between every keystroke.
  const [built, setBuilt] = useState<TexturedSurface | null>(null);
  const hasTextures = !!geomEntry?.textures?.length;
  useEffect(() => {
    if (!geomEntry?.textures?.length) return;
    const halfLen = geomHalfLen(geomEntry);
    if (cachedTexturedSurface(geomEntry, halfLen)) return;
    let live = true;
    void requestTexturedSurface(geomEntry, halfLen).then((surface) => { if (live) setBuilt(surface); });
    return () => { live = false; };
  }, [geomEntry]);
  // The cache answers at once when it has this build; otherwise the last one
  // the worker handed back is drawn until the new one lands.
  const textured = useMemo(
    () => (geomEntry && hasTextures ? cachedTexturedSurface(geomEntry, geomHalfLen(geomEntry)) ?? built : null),
    [geomEntry, hasTextures, built],
  );
  // The argument list buildPaintGeometry needs, taken from the geom's own
  // half-extents rather than from geometryArgs — the same rule the MCP bridge
  // paints by, so an agent's dab and a user's stroke land on the same surface.
  const paintArgs = useMemo(() => {
    if (geomId === -1 || !model?.geom_size) return [];
    return paintArgsFromSize(type, [
      model.geom_size[geomId * 3],
      model.geom_size[geomId * 3 + 1],
      model.geom_size[geomId * 3 + 2],
    ]);
  }, [geomId, model, type]);

  const patterned = textured && textured.regions.some((r) => r.applied) ? textured : null;
  // Paint is keyed to the authored mesh's vertices, which the patterned one
  // does not have — so when both pattern and paint are present we transfer the
  // paint onto the patterned vertices and composite any pattern colour on top.
  const paintLayer = (patterned ? undefined : geomEntry?.paint) as PaintLayer | undefined;
  const showPaint = !patterned && !!nodeId && isPaintable(type, !!node?.isWedge) && (paintMode || !!paintLayer);
  // A pattern's own colour (its palette, or the colour chosen for it), plus
  // any existing `physics_paint` transferred onto the patterned mesh's vertices.
  const patternPaint = useMemo(() => {
    if (!patterned) return undefined;
    const basePaint = geomEntry?.paint as PaintLayer | undefined;
    if (!basePaint || !basePaint.idx.length) return patterned.paint;
    const srcPos = paintSurfacePositionsZup({
      type,
      paint: basePaint,
      vertices: geomEntry?.vertices ?? vertices,
      renderVertices: geomEntry?.renderVertices,
      faces: geomEntry?.faces ?? faces,
      dynamic: geomEntry?.dynamic ?? isDynamic,
      paintArgs,
    });
    if (!srcPos) return patterned.paint;
    const transferred = transferPaintLayer(srcPos, basePaint, patterned.vertices);
    return compositePaintLayers(transferred, patterned.paint, patterned.vertices.length / 3);
  }, [patterned, geomEntry?.paint, geomEntry?.vertices, geomEntry?.renderVertices, geomEntry?.faces, geomEntry?.dynamic, type, vertices, faces, isDynamic, paintArgs]);
  const vertexColored = showPaint || !!patternPaint;
  const [baseR, baseG, baseB] = color ?? [0.8, 0.8, 0.8];
  // A mesh is drawn with crease-aware normals (shadedGeometry below), not the
  // single normal per vertex computeVertexNormals() gives a welded mesh. That
  // one normal averages a flat face into the wall beside it at every corner and
  // hole rim, and the long sliver triangles OpenSCAD and STL exporters fan from
  // there smear it across the whole face: the dark "X" over enclosure walls and
  // drilled plates. The creased copy splits vertices, though, and paint is keyed
  // to the welded vertex indices, so while paint is showing the welded mesh is
  // drawn with flatShading instead (normals from screen-space derivatives;
  // facets show, but nothing smears). Not on a sculpt: its triangles are kept
  // even by its own remeshing, there are no slivers to smear a normal across,
  // and a painted cat drawn faceted looked like a different model.
  const flatShading = type === 'mesh' && showPaint && !node?.isSculpt;
  const glow = geomEntry?.glow ?? 0;
  const materialProps = useMemo(() => {
    return {
      color: bodyColor([baseR, baseG, baseB]),
      // The tint marks the selection only with Hi-Res off; with it on, the
      // composer outlines the selection instead (SelectionOutline).
      ...(isSelected && !hiRes
        ? { emissive: '#3b82f6', emissiveIntensity: 0.2 }
        : { emissive: glow > 0 ? bodyColor([baseR, baseG, baseB]) : '#000', emissiveIntensity: glowIntensity(glow, [baseR, baseG, baseB]) }),
      // The tracer turns emissive off, but for this: see PathTracedView.
      userData: { glow },
      // Satin, like a printed or moulded part. At 0.85 the studio lights in
      // App.tsx spread into a wash and a curved surface shaded about as flat
      // as a box face; at 0.5 they land as soft highlights that show the
      // curvature. Matched to SculptSurface, LatticeSurface and the instanced
      // boxes below, so every kind of body reads the same under the same light.
      roughness: 0.5,
      metalness: 0.02,
      flatShading,
      // Every geom in the scene funnels through this one memo, so the whole
      // viewport switches to wireframe from a single flag. Note this is the
      // material's own wireframe — every triangle of the tessellation, the
      // diagonals included — which is the point here: it is a view of the mesh
      // the machine sees, not the tidied silhouette CsgGhostOutline draws.
      wireframe,
      // With the edge lines on, the surface is pushed back a hair in depth so
      // a line lying exactly on it wins the depth test everywhere rather than
      // stippling in and out of the face. Lines can't be offset in WebGL;
      // triangles can, so it is the mesh that moves.
      ...(showEdges ? { polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 } : {}),
      // Painted surfaces carry their colour per vertex, and Three multiplies the
      // material's colour into it — so the material goes white and the body's
      // own colour is mixed into the attribute instead. That is what keeps the
      // base colour live: change it in the properties panel and the paint stays
      // exactly where it is, over the new colour.
      ...(vertexColored ? { vertexColors: true, color: new THREE.Color(1, 1, 1) } : {}),
      ...(alpha < 1 ? { transparent: true, opacity: alpha, depthWrite: false } : {}),
    };
  }, [baseR, baseG, baseB, isSelected, hiRes, alpha, wireframe, showEdges, vertexColored, flatShading, glow]);

  // Handlers for physical spring dragging, mapped from Three.js coordinates to MuJoCo coordinate space
  const setOrbitEnabled = useOrbitEnable();
  /*
   * An implicit geom — one the model has and the scene graph does not, see
   * `nodeId` above — has no body to select, and these handlers have always
   * passed that absence straight through rather than ignoring the click. Kept
   * exactly so; the assertions below only say it out loud.
   */
  const dragTargetId = dragBodyName ?? nodeId;
  const dragHandlers = useMemo(() => ({
    onClick: (e: ThreeEvent<MouseEvent>) => {
      e.stopPropagation();
      if (!nodeId) return;
      // A paint dab is not a selection: swapping the properties panel out from
      // under every body you colour would make a colouring pass unusable.
      if (useStore.getState().paintMode) return;
      // Shift or Ctrl adds a body to the selection instead of replacing it,
      // the same chord that adds to a selection everywhere else in the app.
      // Two bodies selected is what a boolean between two bodies needs. The
      // Select Multiple mode makes a plain click do the same, once there is
      // a first body to add to.
      if (e.shiftKey || e.ctrlKey || e.metaKey || addsToSelection()) {
        useStore.getState().toggleExtraSelected(nodeId!);
        return;
      }
      /*
       * Clicking the body that is already selected swaps its handles between
       * move and turn. One gizmo is on screen at a time — two sets on one body
       * is a thicket — so the second click is how the other set is reached.
       *
       * Unless the gizmo is what was just dragged. Letting go of a handle
       * dispatches a click at the body underneath it, which read as a second
       * click and swapped the handles: every turn you made put the arrows back.
       */
      if (isGizmoBusy()) return;
      if (useStore.getState().selectedNodeId === nodeId) useStore.getState().cycleGizmoMode();
      else setSelectedNodeId(nodeId!);
      // And remember WHERE on the body it landed, so a cut can go exactly
      // there, square to the surface. The click already raycasts to select the
      // body; this is the hit it had to compute anyway, and it is what lets one
      // sentence — "click the spot, press Hole" — hold for a primitive, a mesh,
      // an imported STL and a lattice alike.
      publishCutSpot(nodeId!, e);
    },
    onPointerDown: (e: ThreeEvent<PointerEvent>) => {
      if (useStore.getState().isPlaying) {
        if (!dragTargetId) return;
        // Static bodies (0 DOFs along their ancestor chain) cannot be pulled
        // by a drag spring; let orbit/camera drag work instead of drawing a
        // dead spring line to the body's origin.
        const st = useStore.getState();
        const mdl = st.model;
        if (mdl && mdl.body_dofnum && mdl.body_parentid) {
          let bId = -1;
          if (dragBodyName) {
            if (geomId >= 0 && mdl.geom_bodyid) {
              bId = mdl.geom_bodyid[geomId] ?? -1;
            } else if (st.mujoco) {
              bId = st.mujoco.mj_name2id(mdl, st.mujoco.mjtObj.mjOBJ_BODY.value, dragBodyName);
            }
          } else if (nodeId) {
            const findNode = (nodes: SceneNode[]): SceneNode | null => {
              for (const n of nodes) {
                if (n.id === nodeId) return n;
                const hit = findNode(n.children || []);
                if (hit) return hit;
              }
              return null;
            };
            const targetNode = findNode(st.sceneGraph.nodes || []);
            bId = targetNode ? (
              st.mujoco
                ? (() => {
                    for (let b = 0; b < mdl.nbody; b++) {
                      const nm = st.mujoco!.mj_id2name(mdl, st.mujoco!.mjtObj.mjOBJ_BODY.value, b);
                      if (nm === targetNode.name || nm === targetNode.id) return b;
                    }
                    return -1;
                  })()
                : -1
            ) : -1;
          }
          if (bId > 0) {
            let cur = bId;
            let hasDof = false;
            while (cur > 0) {
              if ((mdl.body_dofnum[cur] ?? 0) > 0) { hasDof = true; break; }
              cur = mdl.body_parentid[cur] ?? 0;
            }
            if (!hasDof) return;
          }
        }
        e.stopPropagation();
        setOrbitEnabled(false);
        st.setDraggedNodeId(dragTargetId);
        st.setDragDistance(e.distance);
        
        const pt = e.point;
        // Transform standard Three.js world coordinates (Y-up) to MuJoCo coordinate space (Z-up)
        st.setDragTarget({ x: pt.x, y: -pt.z, z: pt.y });
        const canvasEl = e.nativeEvent?.target as HTMLElement;
        if (canvasEl && typeof canvasEl.setPointerCapture === 'function') {
          try {
            canvasEl.setPointerCapture(e.pointerId);
          } catch { /* ignore: capture is best-effort */ }
        }
      }
    },
    onPointerUp: (e: ThreeEvent<PointerEvent>) => {
      if (dragTargetId && useStore.getState().draggedNodeId === dragTargetId) {
        e.stopPropagation();
        const canvasEl = e.nativeEvent?.target as HTMLElement;
        if (canvasEl && typeof canvasEl.releasePointerCapture === 'function') {
          try {
            canvasEl.releasePointerCapture(e.pointerId);
          } catch { /* ignore: release is best-effort */ }
        }
        useStore.getState().setDraggedNodeId(null);
        useStore.getState().setDragTarget(null);
        setOrbitEnabled(true);
      }
    },
    onPointerCancel: (e: ThreeEvent<PointerEvent>) => {
      if (dragTargetId && useStore.getState().draggedNodeId === dragTargetId) {
        e.stopPropagation();
        const canvasEl = e.nativeEvent?.target as HTMLElement;
        if (canvasEl && typeof canvasEl.releasePointerCapture === 'function') {
          try {
            canvasEl.releasePointerCapture(e.pointerId);
          } catch { /* ignore: release is best-effort */ }
        }
        useStore.getState().setDraggedNodeId(null);
        useStore.getState().setDragTarget(null);
        setOrbitEnabled(true);
      }
    }
  }), [nodeId, dragBodyName, dragTargetId, geomId, setSelectedNodeId, setOrbitEnabled]);

  const badlyMade = useStore(s => s.sceneGraph.badlyMade);
  const badlyMadeSeed = useStore(s => s.sceneGraph.badlyMadeSeed ?? 1);
  const meshScale = useMemo(() => {
    if (type !== 'mesh' || !nodeId) return null;
    if (node && isJoinBlob(node)) return null;
    const g = node?.geoms?.find((x) => x.name === name);
    if (g?.role === 'visual') return null;
    return geomSizeScale(badlyMade, badlyMadeSeed, nodeId, name);
  }, [type, badlyMade, badlyMadeSeed, nodeId, name, node]);

  // For dynamic meshes, use body xpos/xmat so renderVertices (centroid-local) align correctly.
  const bodyId = useMemo(() => {
    // -1 is also what the shim answers for a geom carrying no body name.
    if (!isDynamic || !model || !mujoco || !nodeId) return -1;
    const byId = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_BODY.value, nodeId);
    if (byId !== -1) return byId;
    if (node?.name) {
      const byName = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_BODY.value, node.name);
      if (byName !== -1) return byName;
    }
    if (geomId !== -1 && model.geom_bodyid && geomId < model.geom_bodyid.length) {
      return model.geom_bodyid[geomId];
    }
    return -1;
  }, [isDynamic, model, mujoco, nodeId, node, geomId]);

  // Compute initial position and rotation from the model/data
  const [initialPos, initialQuat] = useMemo(() => {
    if (!model || !data) return [[0, 0, 0] as [number, number, number], [0, 0, 0, 1] as [number, number, number, number]];
    try {
      // Dynamic meshes: use body xpos/xmat (renderVertices are in body-local space)
      if (isDynamic && bodyId !== -1) {
        const px = data.xpos[bodyId * 3];
        const py = data.xpos[bodyId * 3 + 1];
        const pz = data.xpos[bodyId * 3 + 2];
        const m = data.xmat;
        const offset = bodyId * 9;
        const mat = new THREE.Matrix4().set(
          m[offset], m[offset+1], m[offset+2], 0,
          m[offset+3], m[offset+4], m[offset+5], 0,
          m[offset+6], m[offset+7], m[offset+8], 0,
          0, 0, 0, 1
        );
        const q = new THREE.Quaternion().setFromRotationMatrix(mat);
        return [[px, py, pz] as [number, number, number], [q.x, q.y, q.z, q.w] as [number, number, number, number]];
      }
      if (geomId === -1) return [[0, 0, 0] as [number, number, number], [0, 0, 0, 1] as [number, number, number, number]];
      const ngeom = model.ngeom;
      if (geomId >= ngeom) return [[0, 0, 0] as [number, number, number], [0, 0, 0, 1] as [number, number, number, number]];

      const px = data.geom_xpos[geomId * 3];
      const py = data.geom_xpos[geomId * 3 + 1];
      const pz = data.geom_xpos[geomId * 3 + 2];

      const m = data.geom_xmat;
      const offset = geomId * 9;
      const mat = new THREE.Matrix4().set(
        m[offset],     m[offset + 1], m[offset + 2], 0,
        m[offset + 3], m[offset + 4], m[offset + 5], 0,
        m[offset + 6], m[offset + 7], m[offset + 8], 0,
        0,             0,             0,             1
      );
      const q = new THREE.Quaternion().setFromRotationMatrix(mat);
      return [[px, py, pz] as [number, number, number], [q.x, q.y, q.z, q.w] as [number, number, number, number]];
    } catch {
      return [[0, 0, 0] as [number, number, number], [0, 0, 0, 1] as [number, number, number, number]];
    }
  }, [isDynamic, bodyId, geomId, model, data]);
  // A new Quaternion per render reads to R3F as a new pose, and it put the body
  // back where it started until the next frame's useFrame moved it again.
  const initialQuaternion = useMemo(() => new THREE.Quaternion(...initialQuat), [initialQuat]);

  useFrame(() => {
    // Safety check: ensure closure model/data match current store active ones
    const activeModel = useStore.getState().model;
    const activeData = useStore.getState().data;
    if (model !== activeModel || data !== activeData) return;

    if ((window as FrameFlagWindow).DISABLE_USEFRAME) return;
    // Jointless bodies (and bodies under jointless ancestors) can never move —
    // their transform was already set once via initialPos/initialQuat, so
    // skip the per-frame geom_xpos/geom_xmat read + matrix rebuild entirely.
    // A 48-segment curve otherwise costs 48 of these every frame for nothing.
    if (staticBody) return;
    if (type === 'mesh' && !isDynamic) return;
    if (!meshRef.current || !model || !data) return;

    try {
      // Dynamic meshes: track body xpos/xmat (renderVertices are in body-local space)
      if (isDynamic && bodyId !== -1) {
        const px = data.xpos[bodyId * 3];
        const py = data.xpos[bodyId * 3 + 1];
        const pz = data.xpos[bodyId * 3 + 2];
        const m = data.xmat;
        const offset = bodyId * 9;
        rotationMatrix.set(
          m[offset], m[offset+1], m[offset+2], 0,
          m[offset+3], m[offset+4], m[offset+5], 0,
          m[offset+6], m[offset+7], m[offset+8], 0,
          0, 0, 0, 1
        );
        meshRef.current.position.set(px, py, pz);
        meshRef.current.quaternion.setFromRotationMatrix(rotationMatrix);
        return;
      }

      if (geomId === -1) return;
      const ngeom = model.ngeom;
      if (geomId >= ngeom) return;

      const px = data.geom_xpos[geomId * 3];
      const py = data.geom_xpos[geomId * 3 + 1];
      const pz = data.geom_xpos[geomId * 3 + 2];

      const m = data.geom_xmat;
      const offset = geomId * 9;
      rotationMatrix.set(
        m[offset],     m[offset + 1], m[offset + 2], 0,
        m[offset + 3], m[offset + 4], m[offset + 5], 0,
        m[offset + 6], m[offset + 7], m[offset + 8], 0,
        0,             0,             0,             1
      );

      meshRef.current.position.set(px, py, pz);
      meshRef.current.quaternion.setFromRotationMatrix(rotationMatrix);
    } catch {
      // Safely ignore deleted object or transition errors
    }
  });

  /*
   * Deformation, if this surface has taken any.
   *
   * Dents live outside the scene graph entirely (see store/dentStore.ts) because
   * writing vertices through the store would rebuild the MuJoCo model and throw
   * away the very drop that caused the dent. So they arrive here as an overlay
   * on the geom's own vertices, keyed by node and geom name.
   *
   * Rebuilding the whole BufferGeometry per dent rather than patching the
   * attribute in place is deliberate: a dent is a rare event — the worker will
   * not report another blow to the same body for a quarter of a second — so this
   * costs nothing worth the complexity of a hand-managed buffer, and it keeps
   * the ordinary undented path byte-for-byte what it always was.
   */
  const dent = useDentStore((s) => s.dents[dentKey(nodeId ?? '', name)]);

  // Build Three.js BufferGeometry from inline vertex/face arrays for mesh type
  const meshBufferGeometry = useMemo(() => {
    if (type !== 'mesh' || !vertices || !faces) return null;
    const geo = new THREE.BufferGeometry();
    // The patterned surface is built in the geom's Z-up frame. A dynamic mesh
    // is drawn in that frame; a static one is drawn from its Y-up `vertices`,
    // so it is turned back the way mjcf.ts turns those up.
    const pattern = !dent && patterned
      ? (isDynamic ? patterned.vertices : zupToYup(patterned.vertices))
      : null;
    const positions = dent
      ? new Float32Array(dent.mesh.positions.subarray(0, dent.mesh.vertexCount * 3))
      : new Float32Array(pattern ?? vertices);
    const indices = dent
      ? new Uint32Array(dent.mesh.faces.subarray(0, dent.mesh.faceCount * 3))
      : new Uint32Array(pattern ? patterned!.faces : faces);
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geo.setIndex(new THREE.BufferAttribute(indices, 1));
    geo.computeBoundingBox();
    geo.computeBoundingSphere();
    return geo;
    // `dent` itself is intentionally not a dependency: a new store object is
    // handed out on every dent, and the version is the thing that says whether
    // the geometry actually changed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [type, vertices, faces, dent?.version, patterned, isDynamic]);
  // What is actually drawn: the same triangles, split along creases so flat
  // faces light flat and curved ones smooth (see flatShading above). Paint,
  // the edge overlay and the open-sculpt inside wall keep the welded copy.
  const shadedGeometry = useMemo(() => {
    if (!meshBufferGeometry || showPaint) return meshBufferGeometry;
    const sourceVerts = !dent && patterned
      ? (isDynamic ? patterned.vertices : meshBufferGeometry.getAttribute('position').array)
      : !dent && vertices
        ? vertices
        : meshBufferGeometry.getAttribute('position').array;
    const sourceFaces = !dent && patterned
      ? patterned.faces
      : !dent && faces
        ? faces
        : meshBufferGeometry.getIndex()!.array;
    const { positions, normals, index } = creasedGeometry(sourceVerts, sourceFaces);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
    geo.setIndex(new THREE.BufferAttribute(index, 1));
    if (!dent && patternPaint) {
      geo.setAttribute('color', new THREE.BufferAttribute(colorsForCopy([baseR, baseG, baseB], patternPaint, sourceFaces, index, positions.length / 3), 3));
    }
    if (meshBufferGeometry.boundingBox) geo.boundingBox = meshBufferGeometry.boundingBox.clone();
    if (meshBufferGeometry.boundingSphere) geo.boundingSphere = meshBufferGeometry.boundingSphere.clone();
    return geo;
  }, [meshBufferGeometry, showPaint, dent, patterned, patternPaint, baseR, baseG, baseB, isDynamic, vertices, faces]);
  useEffect(() => () => {
    if (shadedGeometry && shadedGeometry !== meshBufferGeometry) shadedGeometry.dispose();
  }, [shadedGeometry, meshBufferGeometry]);
  /*
   * Whether this is a sculpt with a hole left open by the scissors.
   *
   * Only a sculpt, and only when it really is open: everywhere else a missing
   * back face is exactly what should show, because it is how an inside-out
   * mesh gives itself away (see CLAUDE.md on face winding).
   */
  const openSculpt = useMemo(
    () => type === 'mesh' && !!node?.isSculpt && !!faces?.length && !facesWatertight(faces),
    [type, node?.isSculpt, faces],
  );
  const insideColor = useMemo(
    () => bodyColor([baseR, baseG, baseB]).multiplyScalar(0.45),
    [baseR, baseG, baseB],
  );

  // R3F frees nothing passed in through `geometry=`, so every sculpt stroke,
  // boolean and dent would otherwise strand a set of GPU buffers.
  useEffect(() => () => { meshBufferGeometry?.dispose(); }, [meshBufferGeometry]);

  // The stored tessellation wins over a freshly computed one. Resizing a
  // painted die rebuilds the box at the new size with the same subdivisions, so
  // vertex N is still the same point on the same face and the pips scale with
  // it instead of being dropped for a length mismatch.
  const paintRes = useMemo(
    () => (
      paintLayer
        ? paintLayer.res
        : type === 'mesh'
          ? (vertices?.length ? paintMeshResolution(vertices) : [])
          : paintResolution(type, paintArgs)
    ),
    [paintLayer, type, vertices, paintArgs]
  );

  const paintGeometry = useMemo(() => {
    if (!showPaint) return null;
    if (type === 'mesh') {
      // A smooth-shaded paint surface (a sculpt's, see flatShading) needs
      // normals, and the welded copy is otherwise drawn without any.
      if (meshBufferGeometry && !meshBufferGeometry.getAttribute('normal')) meshBufferGeometry.computeVertexNormals();
      if (!meshBufferGeometry || !paintRes.length) return meshBufferGeometry;
      const pos = meshBufferGeometry.getAttribute('position')?.array as Float32Array | undefined;
      const idx = meshBufferGeometry.getIndex()?.array as Uint32Array | undefined;
      if (!pos?.length || !idx?.length) return meshBufferGeometry;
      return buildMeshPaintGeometry(pos, idx, paintRes);
    }
    if (!paintArgs.length || paintArgs.some((a: number) => a === undefined || isNaN(a))) return null;
    return buildPaintGeometry(type, paintArgs, paintRes);
  }, [showPaint, type, meshBufferGeometry, paintArgs, paintRes]);

  useEffect(() => {
    // Only the geometries built here are ours to free — an un-subdivided mesh
    // hands back meshBufferGeometry, which has its own cleanup above.
    if (!paintGeometry || paintGeometry === meshBufferGeometry) return;
    return () => paintGeometry.dispose();
  }, [paintGeometry, meshBufferGeometry]);

  // A patterned primitive, drawn as the mesh it now is, with crease-aware
  // normals so a fluted face lights as flutes rather than as one smooth blur.
  const patternedGeometry = useMemo(() => {
    if (type === 'mesh' || !patterned) return null;
    const { positions, normals, index } = creasedGeometry(new Float32Array(patterned.vertices), new Uint32Array(patterned.faces));
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
    geo.setIndex(new THREE.BufferAttribute(index, 1));
    if (patternPaint) {
      geo.setAttribute('color', new THREE.BufferAttribute(colorsForCopy([baseR, baseG, baseB], patternPaint, patterned.faces, index, positions.length / 3), 3));
    }
    return geo;
  }, [type, patterned, patternPaint, baseR, baseG, baseB]);
  useEffect(() => () => { patternedGeometry?.dispose(); }, [patternedGeometry]);

  const { handlers: paintHandlers, cursorRef } = useVertexPaint({
    nodeId,
    name,
    geometry: paintGeometry,
    baseColor: color ?? [0.8, 0.8, 0.8, 1],
    layer: paintLayer,
    res: paintRes,
    enabled: showPaint && paintMode,
    setOrbitEnabled,
    onStrokeStart: beginPaintStroke,
  });

  // The ring showing where the brush will land. Drawn on top of the surface so
  // it stays readable in a hollow that would otherwise occlude it.
  const brushCursor = showPaint && paintMode ? (
    <mesh ref={cursorRef} visible={false} raycast={NOOP_RAYCAST}>
      <ringGeometry args={[0.9, 1, 48]} />
      <meshBasicMaterial color="#f0abfc" transparent opacity={0.95} side={THREE.DoubleSide} depthTest={false} toneMapped={false} />
    </mesh>
  ) : null;

  // Memoize dynamic-mesh local offset transform so R3F does not receive fresh
  // Quaternion/array instances on every re-render.
  const { localPos, localQuat } = useMemo(() => {
    if (type !== 'mesh' || !isDynamic || !geomEntry || geomEntry.csgDerived) {
      return { localPos: undefined as [number, number, number] | undefined, localQuat: undefined as THREE.Quaternion | undefined };
    }
    const hasLocalOffset = (
      (Array.isArray(geomEntry.pos) && (geomEntry.pos[0] !== 0 || geomEntry.pos[1] !== 0 || geomEntry.pos[2] !== 0)) ||
      (Array.isArray(geomEntry.quat) && geomEntry.quat.length === 4) ||
      (Array.isArray(geomEntry.euler) && (geomEntry.euler[0] !== 0 || geomEntry.euler[1] !== 0 || geomEntry.euler[2] !== 0))
    );
    if (!hasLocalOffset) {
      return { localPos: undefined as [number, number, number] | undefined, localQuat: undefined as THREE.Quaternion | undefined };
    }
    const pos: [number, number, number] | undefined = Array.isArray(geomEntry.pos) && geomEntry.pos.length === 3
      ? [geomEntry.pos[0], geomEntry.pos[1], geomEntry.pos[2]]
      : undefined;
    let quat: THREE.Quaternion | undefined;
    if (Array.isArray(geomEntry.quat) && geomEntry.quat.length === 4) {
      quat = new THREE.Quaternion(geomEntry.quat[1], geomEntry.quat[2], geomEntry.quat[3], geomEntry.quat[0]).normalize();
    } else if (Array.isArray(geomEntry.euler) && geomEntry.euler.length === 3) {
      const deg = Math.PI / 180;
      quat = new THREE.Quaternion().setFromEuler(
        new THREE.Euler(geomEntry.euler[0] * deg, geomEntry.euler[1] * deg, geomEntry.euler[2] * deg, 'XYZ'),
      );
    }
    return { localPos: pos, localQuat: quat };
  }, [type, isDynamic, geomEntry]);

  /**
   * The primitive's surface as a geometry, for the edge pass. Mirrors the JSX
   * primitives below argument for argument — a 32-segment cylinder here and a
   * 32-segment cylinder there — so the lines land on the corners drawn. Built
   * only while edges are on: the JSX path stays as it is for everyone else.
   */
  const isWedge = node?.isWedge;
  const wedgeWidth = node?.width;
  const wedgeDepth = node?.depth;
  const wedgeHeight = node?.height;
  const edgeGeometry = useMemo(() => {
    if (!showEdges || type === 'mesh') return null;
    if (isWedge) return wedgeGeometry(wedgeWidth || 2.0, wedgeDepth || 1.0, wedgeHeight || 0.5);
    if (!geometryArgs || geometryArgs.length === 0 || geometryArgs.some(arg => arg === undefined || isNaN(arg))) return null;
    const a = geometryArgs;
    switch (type) {
      case 'box': return new THREE.BoxGeometry(a[0], a[1], a[2]);
      case 'sphere': return new THREE.SphereGeometry(a[0], a[1], a[2]);
      case 'ellipsoid': return new THREE.SphereGeometry(1, segments.sphereWidth, segments.sphereHeight);
      case 'capsule': return new THREE.CapsuleGeometry(a[0], a[1], a[2], a[3]);
      case 'cylinder': return new THREE.CylinderGeometry(a[0], a[0], a[1] * 2, segments.radial);
      default: return null;
    }
  }, [showEdges, type, isWedge, wedgeWidth, wedgeDepth, wedgeHeight, geometryArgs, segments]);
  useEffect(() => () => { edgeGeometry?.dispose(); }, [edgeGeometry]);

  const primitiveEdges = showEdges && edgeGeometry ? (
    <FeatureEdges
      geometry={edgeGeometry}
      threshold={EDGE_THRESHOLD_PRIMITIVE}
      rotation={type === 'capsule' || type === 'cylinder' ? [Math.PI / 2, 0, 0] : undefined}
      scale={type === 'ellipsoid' ? [geometryArgs[0], geometryArgs[1], geometryArgs[2]] : undefined}
    />
  ) : null;

  if (type === 'mesh') {
    if (!meshBufferGeometry) return null;
    const meshEdges = showEdges ? (
      <FeatureEdges geometry={meshBufferGeometry} threshold={EDGE_THRESHOLD_MESH} />
    ) : null;
    const renderedMaterial = (
      <meshStandardMaterial key={`${alpha < 1 ? 'blend' : 'solid'}:${vertexColored}`} {...materialProps} side={THREE.FrontSide} />
    );
    // The inside of a sculpt the scissors left open — see SculptSurface, which
    // draws the same thing while the tools are up.
    const insideWall = openSculpt ? (
      <mesh geometry={meshBufferGeometry} raycast={NOOP_RAYCAST}>
        <meshStandardMaterial color={insideColor} roughness={0.95} metalness={0} side={THREE.BackSide} />
      </mesh>
    ) : null;

    if (isDynamic) {
      return (
        <group name={nodeId} userData={geomTag} ref={meshRef} position={initialPos} quaternion={initialQuaternion}>
          <group position={localPos} quaternion={localQuat} scale={meshScale ?? undefined}>
            <mesh castShadow receiveShadow geometry={(showPaint && paintGeometry ? paintGeometry : shadedGeometry)!} {...dragHandlers} {...paintHandlers}>
              {renderedMaterial}
              {brushCursor}
            </mesh>
            {insideWall}
            {meshEdges}
          </group>
        </group>
      );
    }
    // Static mesh: vertices baked in Three.js world space — no position/rotation applied.
    return (
      <group name={nodeId} userData={geomTag}>
        <mesh castShadow receiveShadow geometry={(showPaint && paintGeometry ? paintGeometry : shadedGeometry)!} {...dragHandlers} {...paintHandlers}>
          {renderedMaterial}
          {brushCursor}
        </mesh>
        {insideWall}
        {meshEdges}
      </group>
    );
  }

  if (geomId === -1 || !geometryArgs || geometryArgs.length === 0 || geometryArgs.some(arg => arg === undefined || isNaN(arg))) {
    return null;
  }

  const renderedGeomMaterial = (
    <meshStandardMaterial key={`${alpha < 1 ? 'blend' : 'solid'}:${vertexColored}`} {...materialProps} />
  );

  if (patternedGeometry) {
    return (
      <group name={nodeId} userData={geomTag} ref={meshRef} position={initialPos} quaternion={initialQuaternion}>
        {/* Already in the geom's own frame, cylinders along +Z included, so
            none of the rotation the JSX primitives below are given. */}
        <mesh castShadow receiveShadow geometry={patternedGeometry} {...dragHandlers}>
          {renderedGeomMaterial}
        </mesh>
        {primitiveEdges}
      </group>
    );
  }

  if (paintGeometry) {
    return (
      <group
        name={nodeId}
        userData={geomTag}
        ref={meshRef}
        position={initialPos}
        quaternion={initialQuaternion}
      >
        <mesh
          castShadow
          receiveShadow
          geometry={paintGeometry}
          // The same orientation and scaling the JSX primitives are given, so
          // that turning the brush on does not move the body a millimetre.
          rotation={type === 'capsule' || type === 'cylinder' ? [Math.PI / 2, 0, 0] : undefined}
          scale={type === 'ellipsoid' ? [geometryArgs[0], geometryArgs[1], geometryArgs[2]] : undefined}
          {...dragHandlers}
          {...paintHandlers}
        >
          {renderedGeomMaterial}
          {brushCursor}
        </mesh>
        {primitiveEdges}
      </group>
    );
  }

  return (
    <group
      name={nodeId}
      userData={geomTag}
      ref={meshRef}
      position={initialPos}
      quaternion={initialQuaternion}
    >
      {node?.isWedge ? (
        <mesh castShadow receiveShadow {...dragHandlers}>
          <WedgeGeometry width={node.width || 2.0} depth={node.depth || 1.0} height={node.height || 0.5} />
          {renderedGeomMaterial}
        </mesh>
      ) : type === 'sphere' ? (
        <mesh castShadow receiveShadow {...dragHandlers}>
          <sphereGeometry args={geometryArgs as [number, number, number]} />
          {renderedGeomMaterial}
        </mesh>
      ) : type === 'box' ? (
        <>
          <mesh castShadow receiveShadow {...dragHandlers}>
            <boxGeometry args={geometryArgs as [number, number, number]} />
            {renderedGeomMaterial}
          </mesh>
        </>
      ) : type === 'ellipsoid' ? (
        <mesh castShadow receiveShadow scale={[geometryArgs[0], geometryArgs[1], geometryArgs[2]]} {...dragHandlers}>
          <sphereGeometry args={[1, segments.sphereWidth, segments.sphereHeight]} />
          {renderedGeomMaterial}
        </mesh>
      ) : null}
      {type === 'capsule' && (
        <mesh castShadow receiveShadow rotation={[Math.PI / 2, 0, 0]} {...dragHandlers}>
          <capsuleGeometry args={geometryArgs as [number, number, number, number]} />
          {renderedGeomMaterial}
        </mesh>
      )}
      {type === 'cylinder' && (
        <mesh castShadow receiveShadow rotation={[Math.PI / 2, 0, 0]} {...dragHandlers}>
          <cylinderGeometry args={[geometryArgs[0], geometryArgs[0], geometryArgs[1] * 2, segments.radial]} />
          {renderedGeomMaterial}
        </mesh>
      )}
      {primitiveEdges}
    </group>
  );
});



// Drag interaction controller that handles window-level mouse/pointer movements
export const DragInteractionController = () => {
  const getThree = useThree((s) => s.get);
  const gl = useThree((s) => s.gl);
  const setOrbitEnabled = useOrbitEnable();

  useEffect(() => {
    const ndc = new THREE.Vector2();
    const targetPt = new THREE.Vector3();
    const handlePointerMove = (e: PointerEvent) => {
      const { draggedNodeId, dragDistance } = useStore.getState();
      if (!draggedNodeId) return;

      // Project mouse screen coordinates relative to canvas bounding client rect
      const rect = gl.domElement.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      
      ndc.set((x / rect.width) * 2 - 1, -(y / rect.height) * 2 + 1);

      const { camera, raycaster } = getThree();
      raycaster.setFromCamera(ndc, camera);
      raycaster.ray.at(dragDistance, targetPt);

      // Transform standard Three.js world coordinates (Y-up) to MuJoCo coordinate space (Z-up)
      useStore.getState().setDragTarget({
        x: targetPt.x,
        y: -targetPt.z,
        z: targetPt.y
      });
    };

    const handlePointerUp = () => {
      const { draggedNodeId } = useStore.getState();
      if (draggedNodeId) {
        useStore.getState().setDraggedNodeId(null);
        useStore.getState().setDragTarget(null);
        // Whoever turned the camera off owes it an on again — a finger lifted
        // outside the body it grabbed comes through here rather than through
        // the geom's own pointerup.
        setOrbitEnabled(true);
      }
    };

    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerUp);
    window.addEventListener('blur', handlePointerUp);

    return () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerUp);
      window.removeEventListener('blur', handlePointerUp);
    };
  }, [getThree, gl, setOrbitEnabled]);

  return null;
};


// Real-time mouse drag physical spring force line renderer
export const MouseDragForceRenderer = ({ model, data, mujoco }: { model: ModelMirror | null; data: DataMirror | null; mujoco: MujocoShim | null }) => {
  const draggedNodeId = useStore((state) => state.draggedNodeId);
  // The target is read per frame, not subscribed to: it changes on every
  // pointer move of a drag, and a subscription re-rendered this for each one
  // only to hand useFrame a value it can read for itself.
  const lineRef = useRef<THREE.Line>(null);
  const bodyIdCache = useRef<Record<string, number>>({});
  const lineGeometry = useMemo(() => {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(6), 3));
    return geo;
  }, []);
  useEffect(() => () => lineGeometry.dispose(), [lineGeometry]);
  useEffect(() => {
    if (!model || !mujoco) return;
    const c: Record<string, number> = {};
    for (let b = 0; b < model.nbody; b++) {
      const name = mujoco.mj_id2name(model, mujoco.mjtObj.mjOBJ_BODY.value, b);
      if (name) c[name] = b;
    }
    const sceneGraph = useStore.getState().sceneGraph;
    const rawIds = { ...c };
    const findHeaviest = (n: SceneNode): { bId: number; mass: number } => {
      const ownId = rawIds[n.name] ?? rawIds[n.id];
      let bestId = ownId ?? -1;
      let bestMass = bestId !== -1 && model.body_mass ? (model.body_mass[bestId] ?? 0) : 0;
      for (const ch of n.children || []) {
        const sub = findHeaviest(ch);
        if (sub.bId !== -1 && (bestId === -1 || sub.mass > bestMass)) {
          bestId = sub.bId;
          bestMass = sub.mass;
        }
      }
      return { bId: bestId, mass: bestMass };
    };
    const mapIds = (nodes: SceneNode[]) => {
      if (!nodes) return;
      for (const n of nodes) {
        // Cloth drags pull XPBD vertices directly (`useClothGrab`), never a rigid child body.
        if (!n.cloth) {
          const { bId } = findHeaviest(n);
          if (bId !== -1) {
            c[n.id] = bId;
            if (n.name) c[n.name] = bId;
          }
        }
        mapIds(n.children);
      }
    };
    mapIds(sceneGraph?.nodes || []);
    bodyIdCache.current = c;
  }, [model, mujoco]);

  useFrame(() => {
    const activeModel = useStore.getState().model;
    const activeData = useStore.getState().data;
    if (model !== activeModel || data !== activeData) return;
    if ((window as FrameFlagWindow).DISABLE_USEFRAME) return;
    if (!model || !data || !mujoco || !draggedNodeId || !lineRef.current) return;
    const dragTarget = useStore.getState().dragTarget;
    // A sculpt stroke claims draggedNodeId too, and pulls on nothing. Not
    // culled: the geometry is rewritten in place and its bounds never are.
    lineRef.current.frustumCulled = false;
    if (!dragTarget) {
      lineRef.current.visible = false;
      return;
    }

    try {
      const bId = bodyIdCache.current[draggedNodeId] ?? -1;
      if (bId === -1) {
        lineRef.current.visible = false;
        return;
      }
      lineRef.current.visible = true;

      // Anchor at body CoM (xipos) when available so bodies with offset geoms
      // (e.g. fromto cylinders) don't draw a spring line to [0, 0, 0].
      const src = (data as DataMirror & { xipos?: ArrayLike<number> }).xipos ?? data.xpos;
      const px = src[bId * 3];
      const py = src[bId * 3 + 1];
      const pz = src[bId * 3 + 2];

      // Parent group has rotation={[-Math.PI / 2, 0, 0]} which converts MuJoCo Z-up space to Three.js Y-up.
      // Inside this group, local coordinates ARE MuJoCo Z-up (x, y, z).
      const posAttr = lineGeometry.getAttribute('position') as THREE.BufferAttribute;
      const arr = posAttr.array as Float32Array;
      arr[0] = px; arr[1] = py; arr[2] = pz;
      arr[3] = dragTarget.x; arr[4] = dragTarget.y; arr[5] = dragTarget.z;
      posAttr.needsUpdate = true;
    } catch {
      // Safe check
    }
  });

  if (!draggedNodeId) return null;

  return (
    /* `line` in JSX resolves to @types/react's SVG element, not to
       @react-three/fiber's THREE.Line: both augment the same JSX namespace and
       the DOM one wins. R3F's reconciler renders a THREE.Line here, so only the
       ref's declared type needs correcting. */
    <line ref={lineRef as unknown as React.Ref<SVGLineElement>}>
      <primitive object={lineGeometry} attach="geometry" />
      <lineBasicMaterial color="#f43f5e" linewidth={4} transparent opacity={0.9} />
    </line>
  );
};



export const SceneCapture = ({ sceneRef }: { sceneRef: React.MutableRefObject<THREE.Scene | null> }) => {
  const scene = useThree((s) => s.scene);
  useEffect(() => { sceneRef.current = scene; }, [scene, sceneRef]);
  return null;
};

// Draggable control-point handles + spline preview for the selected curve
// body. Rendered INSIDE the Z-up→Y-up rotated group, so all positions here are
// raw MuJoCo Z-up coords. Left-drag is free for handle dragging because
// OrbitControls maps LEFT to a no-op in this app — a single *touch*, though,
// is the orbit gesture, so the drag has to switch the controls off for its
// duration or the camera swings while the point is being placed.
export const CurveControlHandles = () => {
  const activeCurveSelected = useStore((s) => {
    if (s.isPlaying || !s.selectedNodeId) return false;
    return Boolean(findSceneNode(s.sceneGraph?.nodes ?? [], s.selectedNodeId)?.isCurve);
  });
  if (!activeCurveSelected) return null;
  return <CurveControlHandlesActive />;
};

const CurveControlHandlesActive = () => {
  const sceneGraph = useStore(s => s.sceneGraph);
  const selectedNodeId = useStore(s => s.selectedNodeId);
  const isPlaying = useStore(s => s.isPlaying);
  const updateCurveParams = useStore(s => s.updateCurveParams);
  const camera = useThree((s) => s.camera);
  const setOrbitEnabled = useOrbitEnable();
  const coarsePointer = useCoarsePointer();
  const [dragIdx, setDragIdx] = useState<number | null>(null);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const dragPlane = useRef(new THREE.Plane());

  // Find the selected curve node and its accumulated world position (accounting
  // for parent body rotations).
  const found = useMemo(() => {
    if (!selectedNodeId || !sceneGraph?.nodes) return null;
    const findCurveNode = (nodes: SceneNode[] | undefined): SceneNode | null => {
      for (const n of nodes || []) {
        if (n.id === selectedNodeId && n.isCurve) return n;
        const child = findCurveNode(n.children);
        if (child) return child;
      }
      return null;
    };
    const node = findCurveNode(sceneGraph.nodes);
    if (!node) return null;
    const world = getNodeWorldPos(sceneGraph.nodes, node.id) || [0, 0, 0];
    return { node, world };
  }, [sceneGraph, selectedNodeId]);

  const splineLine = useMemo(() => {
    if (!found) return null;
    const closed = found.node.curveClosed === true;
    const pts = sampleCatmullRom(found.node.curvePoints || [], 120, closed);
    const arr = pts.map((p: number[]) => new THREE.Vector3(found.world[0] + p[0], found.world[1] + p[1], found.world[2] + p[2]));
    if (closed && arr.length) arr.push(arr[0].clone());
    const geo = new THREE.BufferGeometry().setFromPoints(arr);
    const mat = new THREE.LineBasicMaterial({ color: 0x3b82f6, transparent: true, opacity: 0.8, depthTest: false });
    return new THREE.Line(geo, mat);
  }, [found]);
  useEffect(() => () => {
    if (!splineLine) return;
    splineLine.geometry.dispose();
    (splineLine.material as THREE.Material).dispose();
  }, [splineLine]);

  if (!found || isPlaying) return null;
  const pts: number[][] = found.node.curvePoints || [];

  const toWorldMj = (p: number[]) => [found.world[0] + p[0], found.world[1] + p[1], found.world[2] + p[2]];

  const startDrag = (i: number, e: ThreeEvent<PointerEvent>) => {
    e.stopPropagation();
    setOrbitEnabled(false);
    try { (e.target as HTMLElement).setPointerCapture(e.pointerId); } catch { /* ignore: capture is best-effort */ }
    // Camera-facing drag plane through the handle (in Three.js world space:
    // MuJoCo (x,y,z) → three (x, z, -y))
    const w = toWorldMj(pts[i]);
    const p3 = new THREE.Vector3(w[0], w[2], -w[1]);
    const normal = new THREE.Vector3();
    camera.getWorldDirection(normal);
    dragPlane.current.setFromNormalAndCoplanarPoint(normal, p3);
    setDragIdx(i);
  };

  const moveDrag = (e: ThreeEvent<PointerEvent>) => {
    if (dragIdx === null) return;
    e.stopPropagation();
    const hit = new THREE.Vector3();
    if (!e.ray.intersectPlane(dragPlane.current, hit)) return;
    // three world → MuJoCo: (x, y, z) → (x, -z, y)
    const local = [
      Math.round((hit.x - found.world[0]) * 1000) / 1000,
      Math.round((-hit.z - found.world[1]) * 1000) / 1000,
      Math.round((hit.y - found.world[2]) * 1000) / 1000,
    ];
    const newPts = pts.map(p => [...p]);
    newPts[dragIdx] = local;
    updateCurveParams(found.node.id, { points: newPts });
  };

  const endDrag = (e: ThreeEvent<PointerEvent>) => {
    if (dragIdx === null) return;
    e.stopPropagation();
    try { (e.target as HTMLElement).releasePointerCapture(e.pointerId); } catch { /* ignore: release is best-effort */ }
    setDragIdx(null);
    setOrbitEnabled(true);
  };

  return (
    <group>
      {splineLine && <primitive object={splineLine} />}
      {pts.map((p, i) => {
        const w = toWorldMj(p);
        const active = dragIdx === i || hoverIdx === i;
        return (
          <mesh
            key={i}
            position={[w[0], w[1], w[2]]}
            onPointerDown={(e) => startDrag(i, e)}
            onPointerMove={moveDrag}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
            onPointerOver={(e) => { e.stopPropagation(); setHoverIdx(i); }}
            onPointerOut={() => setHoverIdx(h => (h === i ? null : h))}
          >
            {/* A control point sized for a cursor is smaller than the
                fingertip trying to grab it, so touch gets a bigger sphere. */}
            <sphereGeometry args={[(active ? 0.08 : 0.06) * (coarsePointer ? 1.8 : 1), 16, 16]} />
            <meshBasicMaterial color={dragIdx === i ? '#f59e0b' : '#3b82f6'} depthTest={false} transparent opacity={0.9} />
          </mesh>
        );
      })}
    </group>
  );
};

// All static (jointless, under jointless ancestors) box geoms drawn as ONE
// InstancedMesh: one draw call instead of one mesh+material per segment. This
// is the common repeated-primitive case — curve tracks (28-48 boxes each),
// bridges, scenery. Transforms are read from MuJoCo once per model build, not
// per frame. Clicking an instance selects its owning body; the selected
// body's boxes drop back to individual DynamicGeoms so the highlight and
// per-geom selection still work.
interface StaticBoxInstancesProps {
  geoms: RenderGeom[];
  model: ModelMirror;
  data: DataMirror;
  mujoco: MujocoShim;
  setSelectedNodeId: (id: string | null) => void;
  /** Body currently rendered as individual DynamicGeoms (e.g. selected); zero-scaled in place without remounting the InstancedMesh. */
  hiddenNodeId: string | null;
}

const ZERO_INSTANCE_MATRIX = new THREE.Matrix4().makeScale(0, 0, 0);

export const StaticBoxInstances = React.memo(function StaticBoxInstances({ geoms, model, data, mujoco, setSelectedNodeId, hiddenNodeId }: StaticBoxInstancesProps) {
  const meshRef = useRef<THREE.InstancedMesh>(null);
  const nodeIdByInstance = useMemo(() => geoms.map((g) => g.nodeId), [geoms]);
  const instanceUserData = useMemo(() => ({ nodeIds: nodeIdByInstance }), [nodeIdByInstance]);
  const wireframe = useStore(state => state.wireframe);
  const savedMatricesRef = useRef<THREE.Matrix4[]>([]);
  const prevHiddenRef = useRef<string | null>(null);

  /*
   * A layout effect, not a passive one, and the difference is visible.
   *
   * Three initialises every instance of a new InstancedMesh to the identity
   * matrix, so until the loop below runs each static box is the unit cube this
   * mesh is built from: a metre on a side, at the origin, a little over a metre
   * from where the camera starts. The mesh is new whenever the number of boxes
   * changes (it is keyed on it), and the rebuild lands from a requestAnimationFrame
   * callback, where React defers passive effects to a later task that the next
   * render frame can beat. When it did, the frame showed a dark block filling
   * the window before the real boxes appeared — the "huge object over the
   * camera" flash on preset load. A layout effect runs inside the commit, before
   * any frame can be drawn.
   */
  useLayoutEffect(() => {
    const mesh = meshRef.current;
    if (!mesh || !model || !data || !mujoco) return;
    const mat = new THREE.Matrix4();
    const scale = new THREE.Matrix4();
    const color = new THREE.Color();
    const saved: THREE.Matrix4[] = new Array(geoms.length);
    geoms.forEach((g, idx) => {
      const gid = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_GEOM.value, g.name);
      if (gid === -1 || gid >= model.ngeom) {
        saved[idx] = ZERO_INSTANCE_MATRIX;
        mesh.setMatrixAt(idx, ZERO_INSTANCE_MATRIX);
        return;
      }
      const m = data.geom_xmat;
      const o = gid * 9;
      mat.set(
        m[o],     m[o + 1], m[o + 2], data.geom_xpos[gid * 3],
        m[o + 3], m[o + 4], m[o + 5], data.geom_xpos[gid * 3 + 1],
        m[o + 6], m[o + 7], m[o + 8], data.geom_xpos[gid * 3 + 2],
        0, 0, 0, 1
      );
      const so = gid * 3;
      mat.multiply(scale.makeScale(model.geom_size[so] * 2, model.geom_size[so + 1] * 2, model.geom_size[so + 2] * 2));
      saved[idx] = mat.clone();
      mesh.setMatrixAt(idx, mat);
      const c = g.rgba || [0.8, 0.8, 0.8, 1];
      mesh.setColorAt(idx, bodyColor(c, undefined, color));
    });
    savedMatricesRef.current = saved;
    prevHiddenRef.current = null;
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    mesh.computeBoundingSphere();
  }, [geoms, model, data, mujoco]);

  // Swap only the previously/newly selected body's instance matrices in place
  // so clicking a static box never remounts the InstancedMesh or re-reads MuJoCo.
  useLayoutEffect(() => {
    const mesh = meshRef.current;
    const saved = savedMatricesRef.current;
    const prev = prevHiddenRef.current;
    if (!mesh || prev === hiddenNodeId) return;
    prevHiddenRef.current = hiddenNodeId;
    let touched = false;
    for (let i = 0; i < nodeIdByInstance.length; i++) {
      const nid = nodeIdByInstance[i];
      if (prev && nid === prev && saved[i]) {
        mesh.setMatrixAt(i, saved[i]);
        touched = true;
      } else if (hiddenNodeId && nid === hiddenNodeId) {
        mesh.setMatrixAt(i, ZERO_INSTANCE_MATRIX);
        touched = true;
      }
    }
    if (touched) mesh.instanceMatrix.needsUpdate = true;
  }, [hiddenNodeId, nodeIdByInstance, model, data, mujoco]);

  if (geoms.length === 0) return null;
  return (
    <instancedMesh
      key={geoms.length}
      ref={meshRef}
      args={[undefined, undefined, geoms.length]}
      castShadow
      receiveShadow
      /* Which body each instance belongs to. The click handler already reads it
         off the closure; anything walking the scene from outside — the measure
         tool, which has to name what it snapped to — cannot, and an instanced
         box is the one geom in the app with no named group around it. */
      userData={instanceUserData}
      onClick={(e: ThreeEvent<MouseEvent>) => {
        e.stopPropagation();
        if (useStore.getState().paintMode) return;
        const nid = e.instanceId === undefined ? undefined : nodeIdByInstance[e.instanceId];
        if (!nid) return;
        if (e.shiftKey || e.ctrlKey || e.metaKey || addsToSelection()) {
          useStore.getState().toggleExtraSelected(nid);
          return;
        }
        if (isGizmoBusy()) return;
        if (useStore.getState().selectedNodeId === nid) useStore.getState().cycleGizmoMode();
        else setSelectedNodeId(nid);
        // Same as the ordinary geom click: remember where on the body it landed
        // so a cut can go there. Selecting takes a box out of the instanced mesh
        // and into its own DynamicGeom, so without this the first click on one
        // would aim nothing and the second would.
        publishCutSpot(nid, e);
      }}
    >
      <boxGeometry args={[1, 1, 1]} />
      <meshStandardMaterial wireframe={wireframe} roughness={0.5} metalness={0.02} />
    </instancedMesh>
  );
});


/** Depth-first lookup by id, for the renderer's own use. */
const findSceneNode = (nodes: SceneNode[], id: string): SceneNode | null => {
  for (const node of nodes || []) {
    if (node.id === id) return node;
    const found = findSceneNode(node.children, id);
    if (found) return found;
  }
  return null;
};

/**
 * The lattice editor, mounted outside SceneVisuals.
 *
 * SceneVisuals used to be remounted on every recompile, and every lattice edit
 * recompiles — so an editor mounted inside it was torn down by each of its
 * own commits: its undo history, the outline it was holding, a freehand
 * stroke in mid-drag, all gone the moment they were used. Here it is keyed
 * only on the cage it edits, and survives its own commits whatever its parent
 * does. It draws in the same Z-up wrapper group as everything else.
 */
export const LatticeEditorLayer = ({ model, data, mujoco }: { model: ModelMirror | null; data: DataMirror | null; mujoco: MujocoShim | null }) => {
  const node = useStore((state) => (
    state.latticeNodeId ? findSceneNode(state.sceneGraph?.nodes ?? [], state.latticeNodeId) : null
  ));
  const geom = node?.geoms?.find((g) => g.latticeGeom) ?? node?.geoms?.find((g) => g.type === 'mesh' && !g.csgDerived);
  if (!node?.isLattice || !node.latticeCage || !geom || !model || !data || !mujoco) return null;
  return (
    <group rotation={[-Math.PI / 2, 0, 0]}>
      <LatticeSurface
        key={`${node.id}:${node.latticeVersion ?? 1}`}
        nodeId={node.id}
        version={node.latticeVersion ?? 1}
        geomName={geom.name}
        color={geom.rgba || [0.55, 0.68, 0.85, 1]}
        mujoco={mujoco}
        model={model}
        data={data}
        cage={node.latticeCage}
        subdiv={node.latticeSubdiv ?? 0}
        thickness={node.latticeThickness ?? 0}
      />
    </group>
  );
};

interface SceneVisualsProps {
  model: ModelMirror | null;
  data: DataMirror | null;
  mujoco: MujocoShim | null;
  sceneGraph: SceneGraph | null;
  selectedNodeId: string | null;
  setSelectedNodeId: (id: string | null) => void;
  activeWeakSpot: WeakSpot | null;
  setActiveWeakSpot: (spot: WeakSpot | null) => void;
}

/** A geom the model has that no scene-graph node accounts for. */
interface ImplicitGeom {
  providedGeomId: number;
  name: string;
  type: GeomType;
  rgba: number[];
  /** The body it is part of, when the compiler made it from one: a member's far half or a composite cable/rope. */
  nodeId?: string;
  /** MuJoCo body name for Play-mode spring dragging on composite segments (e.g. `rope_B12`). */
  dragBodyName?: string;
}

/** What a geom is drawn in when it names no colour of its own. */
const DEFAULT_RGBA = [0.8, 0.8, 0.8, 1];

export const SceneVisuals = React.memo(function SceneVisuals({ model, data, mujoco, sceneGraph, selectedNodeId, setSelectedNodeId, activeWeakSpot, setActiveWeakSpot }: SceneVisualsProps) {
  // Every geom name the scene graph accounts for, drawn or not. The implicit-geom
  // pass below uses this — NOT the render list — to decide what in the MuJoCo
  // model is unexplained. A collision-only geom (a boolean body's source
  // primitives, in 'primitives' mode) is deliberately not rendered, and treating
  // it as unexplained would draw the solid ellipsoid right over the mesh whose
  // hole is the entire point.
  const knownGeomNames = useMemo(() => {
    const names = new Map<string, string>();
    const walk = (nodes: SceneNode[]) => {
      for (const node of nodes || []) {
        for (const g of node.geoms || []) if (g.name) names.set(g.name, node.id);
        walk(node.children);
      }
    };
    walk(sceneGraph?.nodes || []);
    return names;
  }, [sceneGraph]);

  // Subscribed rather than read once: entering and leaving the sculpt tools has
  // to swap which renderer draws the body.
  const sculptNodeId = useStore((state) => state.sculptNodeId);
  const latticeNodeId = useStore((state) => state.latticeNodeId);
  // Static boxes are drawn as one InstancedMesh, which shares a single geometry
  // between every box in it — there is nowhere for one box's paint to live. So
  // they come out of the instancing while the brush is out, and stay out for
  // good once they carry paint.
  const paintMode = useStore((state) => state.paintMode);

  /*
   * Every body by id, built once per change to the document, so each geom is
   * handed its node instead of searching for it. The document, not the
   * `sceneGraph` prop: that one has shattered bodies swapped for their shards,
   * and geoms have always looked their node up in the document — the outgoing
   * one while a load is being built, as SceneCanvas draws.
   */
  const documentGraph = useStore((state) => state.outgoingSceneGraph ?? state.sceneGraph);
  const nodeById = useMemo(() => {
    const map = new Map<string, SceneNode>();
    const walk = (nodes: SceneNode[]) => {
      for (const n of nodes || []) {
        if (!map.has(n.id)) map.set(n.id, n);
        walk(n.children);
      }
    };
    walk(documentGraph?.nodes || []);
    return map;
  }, [documentGraph]);
  // A body about to be combined has to look picked, or the operation reads as
  // acting on one body.
  const extraSelectedIds = useStore((state) => state.extraSelectedIds);
  const selectedIds = useMemo(() => {
    const set = new Set(extraSelectedIds);
    if (selectedNodeId) set.add(selectedNodeId);
    return set;
  }, [extraSelectedIds, selectedNodeId]);
  const nodeOf = (id?: string) => (id ? nodeById.get(id) ?? null : null);
  // A geom picked on its own in the hierarchy is tinted alone, when it is drawn
  // as a mesh of its own. A boolean body draws one generated mesh and a cut is
  // a ghost, so picking one of those still tints the body.
  const focusedGeomName = useStore((state) => {
    if (!state.geomFocused || !state.selectedNodeId) return null;
    return nodeById.get(state.selectedNodeId)?.geoms?.[state.activeGeomIndex]?.name ?? null;
  });
  // A clean screenshot (captureStore) tints nothing.
  const cleanCapture = useCapture((state) => state.clean);
  const picked = (id?: string, geomName?: string) => {
    if (cleanCapture || !id || !selectedIds.has(id)) return false;
    if (!focusedGeomName || id !== selectedNodeId || !geomName) return true;
    return !focusedDrawn || geomName === focusedGeomName;
  };

  // Bodies switched off with the hierarchy's eye. Only their drawing goes: they
  // stay in the model, and in knownGeomNames above, so the implicit pass does
  // not draw them back in as unexplained geoms.
  const hiddenNodeIds = useStore((state) => state.hiddenNodeIds);
  const geoms = useMemo(() => {
    if (!sceneGraph) return [];
    const hidden = new Set(hiddenNodeIds);
    const unstuck = badlyMadeProfileOf(sceneGraph.badlyMade).unstickRigidParts;
    const list: RenderGeom[] = [];
    const traverse = (nodes: SceneNode[], ancestorJointed: boolean, ancestorHidden: boolean) => {
      if (!nodes) return;
      for (const node of nodes) {
        const jointed = ancestorJointed || (node.joints && node.joints.length > 0) || node.isComposite === true;
        const isHidden = ancestorHidden || hidden.has(node.id);
        if (node.geoms && !isHidden) {
          // Boolean bodies draw their generated mesh instead of the primitives it
          // was cut from, and never draw the negatives (those are ghosts, below).
          for (const geom of resolveCsgGeoms(node, 'render')) {
            // A flexure leaf is drawn bending by FlexureLeaves, not riding on the body.
            if (geom.bend) continue;
            // isWedge bodies draw a bespoke triangular prism via WedgeGeometry.
            // Their MJCF geom is only a thin slab along the slanted face, so they
            // must never fall through to a generic box renderer.
            list.push({ nodeId: node.id, staticBody: !jointed && !unstuck, customRender: !!node.isWedge, ...geom });
          }
        }
        traverse(node.children, jointed, isHidden);
      }
    };
    traverse(sceneGraph.nodes, false, false);
    return list;
  }, [sceneGraph, hiddenNodeIds]);
  const focusedDrawn = !!focusedGeomName
    && geoms.some((g) => g.nodeId === selectedNodeId && g.name === focusedGeomName);

  const compositePrefixes = useMemo(() => {
    const prefixes: Array<{ prefix: string; nodeId: string }> = [];
    const walk = (nodes: SceneNode[]) => {
      for (const node of nodes || []) {
        if (node.isComposite) {
          const prefix = node.compositePrefix || `${node.name}_`;
          if (prefix) prefixes.push({ prefix, nodeId: node.id });
        }
        walk(node.children);
      }
    };
    walk(sceneGraph?.nodes || []);
    prefixes.sort((a, b) => b.prefix.length - a.prefix.length);
    return prefixes;
  }, [sceneGraph]);

  const implicitGeoms = useMemo(() => {
    if (!model || !mujoco || !model.geom_type) return [];
    const list: ImplicitGeom[] = [];
    const ngeom = model.ngeom;
    for (let i = 0; i < ngeom; i++) {
      const name = mujoco.mj_id2name(model, mujoco.mjtObj.mjOBJ_GEOM.value, i);
      if (name && !knownGeomNames.has(name) && name !== 'floor') {
        const typeId = model.geom_type[i];
        if (typeId === 1) continue; // mjGEOM_HFIELD: collision-only, never drawn as an implicit sphere
        let typeStr: GeomType = 'sphere';
        if (typeId === 2) typeStr = 'sphere';
        else if (typeId === 3) typeStr = 'capsule';
        else if (typeId === 4) typeStr = 'ellipsoid';
        else if (typeId === 5) typeStr = 'cylinder';
        else if (typeId === 6) typeStr = 'box';
        else if (typeId === 7) typeStr = 'mesh';
        
        const offset = i * 4;
        const color = model.geom_rgba 
          ? Array.from(model.geom_rgba.slice(offset, offset + 4)) 
          : [0.6, 0.4, 0.8, 1];

        // A member that breaks under load is compiled as two halves, and the
        // far one, `<geom>~2`, is in the model only (utils/breakModel.ts). It
        // belongs to the member: picking it picks the member, and hiding the
        // member hides it. Likewise, MuJoCo `<composite>` cables/ropes emit
        // `<prefix>G0..N` geoms on `<prefix>B_first..B_last` bodies: map them
        // back to the composite node for selection/visibility and expose the
        // segment's own MuJoCo body name so Play-mode drag pulls that segment.
        let nodeId = name.endsWith('~2') ? knownGeomNames.get(name.slice(0, -2)) : undefined;
        let dragBodyName: string | undefined;
        if (!nodeId && compositePrefixes.length > 0) {
          const match = compositePrefixes.find((p) => name.startsWith(p.prefix));
          if (match) {
            nodeId = match.nodeId;
            const bId = model.geom_bodyid ? model.geom_bodyid[i] : -1;
            if (bId > 0) {
              const bName = mujoco.mj_id2name(model, mujoco.mjtObj.mjOBJ_BODY.value, bId);
              if (bName) dragBodyName = bName;
            } else {
              // Fallback when geom_bodyid isn't mirrored (e.g. before a worker reload):
              // MuJoCo cable composites name geoms `<prefix>G<n>` on `<prefix>B_<n>` / `B_first` / `B_last`.
              const suffix = name.slice(match.prefix.length);
              const m = /^G(\d+)$/.exec(suffix);
              if (m) {
                const idx = Number(m[1]);
                const candidates = idx === 0
                  ? [`${match.prefix}B_first`, `${match.prefix}B_0`]
                  : [`${match.prefix}B_${idx}`, `${match.prefix}B_last`];
                for (const cand of candidates) {
                  if (mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_BODY.value, cand) > 0) {
                    dragBodyName = cand;
                    break;
                  }
                }
              }
            }
          }
        }
        if (nodeId && hiddenNodeIds.includes(nodeId)) continue;
        list.push({
          providedGeomId: i,
          name,
          type: typeStr,
          rgba: color,
          nodeId,
          dragBodyName,
        });
      }
    }
    return list;
  }, [model, mujoco, knownGeomNames, compositePrefixes, hiddenNodeIds]);

  // Derived once per input rather than on every render: StaticBoxInstances
  // keeps its instance list independent of `selectedNodeId` so clicking a
  // static box zero-scales that instance in place instead of remounting the
  // entire InstancedMesh.
  const {
    allPrimitiveGeoms, instancedBoxGeoms, instancedNames, sculptGeom, staticMeshGeoms, dynamicMeshGeoms,
  } = useMemo(() => {
    const allPrimitiveGeoms = geoms.filter(g => g.type !== 'mesh');
    // Static boxes render as one InstancedMesh, which has one material and so
    // no per-box alpha or glow: a pane of glass among them drew as a solid
    // slab, hiding what was behind it.
    const instancedBoxGeoms = paintMode
      ? []
      : allPrimitiveGeoms.filter(g => g.type === 'box' && g.staticBody && !g.customRender && !g.paint && !g.textures?.length && (g.rgba?.[3] ?? 1) >= 1 && !g.glow);
    const instancedNames = new Set(instancedBoxGeoms.map(g => g.name));
    // The body under the sculpt tools is drawn by SculptSurface, which owns the
    // live mesh mid-stroke; the ordinary renderer would draw the last committed
    // stroke right through it.
    // A derived mesh is never the one sculpted: it is rebuilt from its sources.
    const sculptGeom = sculptNodeId ? geoms.find(g => g.type === 'mesh' && !g.csgDerived && g.nodeId === sculptNodeId) : undefined;
    // The same arrangement for the lattice tools: they own the body they are on,
    // and they draw the cage over it, which the ordinary renderer knows nothing
    // about.
    const latticeGeom = latticeNodeId ? geoms.find(g => g.type === 'mesh' && g.nodeId === latticeNodeId) : undefined;
    // Body-local Z-up meshes carry `renderVertices` (including static imported
    // STLs with `dynamic: false` and a non-zero `pos`), so they must live in the
    // Z-up→Y-up rotated group and read the body's world transform; only baked
    // world-space Y-up static meshes (no `renderVertices`) go into staticMeshGeoms.
    const hasBodyLocalMesh = (g: typeof geoms[number]) => Boolean(g.dynamic || g.renderVertices?.length);
    const staticMeshGeoms = geoms.filter(g => g.type === 'mesh' && !hasBodyLocalMesh(g) && g !== sculptGeom && g !== latticeGeom);
    const dynamicMeshGeoms = geoms.filter(g => g.type === 'mesh' && hasBodyLocalMesh(g) && g !== sculptGeom && g !== latticeGeom);
    return { allPrimitiveGeoms, instancedBoxGeoms, instancedNames, sculptGeom, latticeGeom, staticMeshGeoms, dynamicMeshGeoms };
  }, [geoms, paintMode, sculptNodeId, latticeNodeId]);
  const primitiveGeoms = useMemo(
    () => allPrimitiveGeoms.filter(g => !instancedNames.has(g.name) || (selectedNodeId !== null && g.nodeId === selectedNodeId)),
    [allPrimitiveGeoms, instancedNames, selectedNodeId],
  );
  // Picking a different base replaces the mesh wholesale, so the sculpting
  // surface has to be remounted rather than left holding the old one.
  const sculptVersion = sculptNodeId ? (nodeById.get(sculptNodeId)?.sculptVersion ?? 1) : 1;

  if (!model || !data || !mujoco) return null;


  return (
    <>
      {/* Primitive geoms and dynamic meshes live in a Z-up→Y-up rotated group */}
      <group rotation={[-Math.PI / 2, 0, 0]}>
        {primitiveGeoms.map(g => (
          <DynamicGeom
            key={g.name}
            nodeId={g.nodeId}
            name={g.name}
            type={g.type}
            color={g.rgba || DEFAULT_RGBA}
            mujoco={mujoco}
            model={model}
            data={data}
            node={nodeOf(g.nodeId)}
            isSelected={picked(g.nodeId, g.name)}
            setSelectedNodeId={setSelectedNodeId}
            staticBody={g.staticBody}
          />
        ))}
        <StaticBoxInstances geoms={instancedBoxGeoms} model={model} data={data} mujoco={mujoco} setSelectedNodeId={setSelectedNodeId} hiddenNodeId={selectedNodeId} />
        {implicitGeoms.map(g => (
          <DynamicGeom
            key={g.name}
            providedGeomId={g.providedGeomId}
            nodeId={g.nodeId}
            dragBodyName={g.dragBodyName}
            name={g.name}
            type={g.type}
            color={g.rgba}
            mujoco={mujoco}
            model={model}
            data={data}
            node={nodeOf(g.nodeId)}
            isSelected={picked(g.nodeId, g.name.replace(/~2$/, ''))}
            setSelectedNodeId={setSelectedNodeId}
          />
        ))}
        {dynamicMeshGeoms.map(g => (
          <DynamicGeom
            key={g.name}
            nodeId={g.nodeId}
            name={g.name}
            type={g.type}
            color={g.rgba || DEFAULT_RGBA}
            mujoco={mujoco}
            model={model}
            data={data}
            node={nodeOf(g.nodeId)}
            isSelected={picked(g.nodeId, g.name)}
            setSelectedNodeId={setSelectedNodeId}
            vertices={g.renderVertices}
            faces={g.faces}
            dynamic={true}
            staticBody={g.staticBody}
          />
        ))}
        {sculptGeom && (
          <SculptSurface
            key={`${sculptGeom.nodeId}:${sculptVersion}`}
            nodeId={sculptGeom.nodeId}
            geomName={sculptGeom.name}
            color={sculptGeom.rgba || [0.82, 0.72, 0.62, 1]}
            mujoco={mujoco}
            model={model}
            data={data}
            renderVertices={sculptGeom.renderVertices || []}
            faces={sculptGeom.faces || []}
          />
        )}
        {/* The lattice editor is NOT here: see LatticeEditorLayer below. Its
            geom is still kept out of the dynamic meshes above, so the shape is
            not drawn twice while it is being edited. */}
        <PulleyRopesRenderer model={model} data={data} mujoco={mujoco} sceneGraph={sceneGraph} />
        <FlexureLeaves model={model} data={data} mujoco={mujoco} sceneGraph={sceneGraph} />
        <ClothLayer model={model} data={data} sceneGraph={sceneGraph} />
        {!cleanCapture && <CsgNegativeGhosts model={model} data={data} mujoco={mujoco} sceneGraph={sceneGraph} selectedNodeId={selectedNodeId} />}
        <MouseDragForceRenderer model={model} data={data} mujoco={mujoco} />
        <CurveControlHandles />
        <PrintAnalysisOverlay activeSpotId={activeWeakSpot?.id} onSelectSpot={setActiveWeakSpot} />
        <DfmHeatmap />
      </group>
      {/* Static mesh geoms: vertices already in Three.js Y-up space, no rotation needed */}
      {staticMeshGeoms.map(g => (
        <DynamicGeom
          key={g.name}
          nodeId={g.nodeId}
          name={g.name}
          type={g.type}
          color={g.rgba || DEFAULT_RGBA}
          mujoco={mujoco}
          model={model}
          data={data}
          node={nodeOf(g.nodeId)}
          isSelected={picked(g.nodeId, g.name)}
          setSelectedNodeId={setSelectedNodeId}
          vertices={g.vertices}
          faces={g.faces}
        />
      ))}
    </>
  );
});

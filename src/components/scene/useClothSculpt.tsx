/**
 * The garment tools on a piece of cloth (GarmentSculptPanel, GarmentCurvesPanel,
 * ClothArrangePanel turn them on):
 * - Sculpt: two-phase 60 fps main-thread mesh deformation (inflate, deflate, grab,
 *   smooth, erase) into `useGarmentSculpt` session offsets with per-stroke undo/redo,
 *   consolidated into `draft.sculpt` on Apply & Re-drape via un-draped `restPos`.
 * - Draw: left-drag laying a curve on the garment (`draft.curves`).
 * - Arrange: left-drag pulling a cloth point along a route (`cloth.arrange`).
 */
import { useEffect, useRef, useState } from 'react';
import { useThree, type ThreeEvent } from '@react-three/fiber';
import * as THREE from 'three';
import { useStore } from '../../store/useStore';
import { useGarmentSculpt } from '../../store/garmentSculptStore';
import { useOrbitEnable } from './useOrbitEnable';
import { walkBodiesWorld } from '../../utils/bodyWorld';
import { clothFrame } from '../../utils/cloth/clothFrame';
import { STROKE_SPACING } from '../../utils/cloth/garmentSculpt';
import {
  applyBrushDab,
  type SculptBrushMode,
  type SculptSessionStroke,
} from '../../utils/cloth/garmentSculptSession';
import { PEN_STEP, penCurve } from '../../utils/cloth/garmentCurves';
import type { SceneNode } from '../../types/scene';
import type { ClothPull } from '../../types/cloth';
import type { DataMirror, ModelMirror } from '../../types/sceneLayer';
import type { FlexInfo } from '../../workers/physicsWorkerProtocol';

const Z = new THREE.Vector3(0, 0, 1);
const _ndc = new THREE.Vector2();
const _raycaster = new THREE.Raycaster();
const _planeHit = new THREE.Vector3();
const _normalScratch = new THREE.Vector3();
const _cornerScratch = new THREE.Vector3();
const PEN_RING = 0.008;
const RING_GEOM = new THREE.RingGeometry(0.9, 1, 48);
const MARK_GEOM = new THREE.SphereGeometry(1, 8, 6);
const MARK_MAT = new THREE.MeshBasicMaterial({ color: 0xa855f7, depthTest: false, transparent: true, opacity: 0.9 });

const BRUSH_RING_MATS: Record<SculptBrushMode, THREE.MeshBasicMaterial> = {
  inflate: new THREE.MeshBasicMaterial({ color: 0xa855f7, side: THREE.DoubleSide, depthTest: false, transparent: true, opacity: 0.85 }),
  deflate: new THREE.MeshBasicMaterial({ color: 0x6366f1, side: THREE.DoubleSide, depthTest: false, transparent: true, opacity: 0.85 }),
  grab: new THREE.MeshBasicMaterial({ color: 0x10b981, side: THREE.DoubleSide, depthTest: false, transparent: true, opacity: 0.85 }),
  smooth: new THREE.MeshBasicMaterial({ color: 0x0ea5e9, side: THREE.DoubleSide, depthTest: false, transparent: true, opacity: 0.85 }),
  erase: new THREE.MeshBasicMaterial({ color: 0xf43f5e, side: THREE.DoubleSide, depthTest: false, transparent: true, opacity: 0.85 }),
};

let nextStrokeId = 1;

/** Shared per-garment active stroke so dragging across panel seams never drops points. */
interface SharedStroke {
  owner: string;
  kind: 'draw' | 'sculpt';
  points: THREE.Vector3[];
  pull: boolean;
  onUpdate: (pts: THREE.Vector3[]) => void;
  // Live 60 fps sculpt session fields
  sculptStroke?: SculptSessionStroke;
  sculptFlexes?: FlexInfo[];
  basePos?: ArrayLike<number>;
  worldToGarment?: THREE.Matrix4 | null;
  garmentToWorld?: THREE.Matrix4 | null;
  grabPlane?: THREE.Plane;
  grabObj?: THREE.Object3D;
  grabPrev?: THREE.Vector3;
  grabAnchor?: [number, number, number];
  grabNormal?: [number, number, number];
}
const activeStrokes = new Map<string, SharedStroke>();

/** The frame the garment is modelled in (its form's, when fitted to one), from the graph as it is now. */
export function garmentWorldMatrix(id: string, nodesArg?: SceneNode[]): THREE.Matrix4 | null {
  const nodes = nodesArg ?? useStore.getState().sceneGraph?.nodes;
  let found: THREE.Matrix4 | null = null;
  walkBodiesWorld(nodes, (n, w) => { if (n.id === id) found = clothFrame(nodes, n, w).clone(); });
  return found;
}

/** Collect all rendered flexes belonging to a cloth node. */
export function garmentFlexesOf(node: SceneNode): FlexInfo[] {
  const model = useStore.getState().model as ModelMirror | null;
  const bodyName = node.name || node.id;
  return (model?.flexes ?? []).filter((f) => f.vertnum > 0 && f.name.slice(0, f.name.lastIndexOf('__')) === bodyName);
}

/** A drag's path as a pull's route: its interior points this far apart at least, metres. */
const ROUTE_STEP = 0.06;

export function useClothSculpt(node: SceneNode | undefined, flex: FlexInfo) {
  const rebuiltWith = flex;
  const { camera, gl } = useThree();
  const setOrbitEnabled = useOrbitEnable();
  const holdingOrbit = useRef(false);
  const releaseOrbit = () => {
    if (holdingOrbit.current) {
      holdingOrbit.current = false;
      setOrbitEnabled(true);
    }
  };
  // Arranging: the point grabbed (by its place on its piece's pattern), the plane it is dragged in, the path so far.
  const grab = useRef<{ piece: string; at: [number, number]; plane: THREE.Plane; obj: THREE.Object3D; path: THREE.Vector3[] } | null>(null);
  const isPlaying = useStore((s) => s.isPlaying);
  const toolTarget = useGarmentSculpt((s) => !!node && s.target === node.id);
  // Suspended while playing so left-dragging grabs the live cloth instead of sculpting.
  const active = toolTarget && !isPlaying;
  const pen = useGarmentSculpt((s) => s.tool === 'draw');
  const hand = useGarmentSculpt((s) => s.tool === 'arrange');
  const brushMode = useGarmentSculpt((s) => s.brushMode);
  const brushRadius = useGarmentSculpt((s) => s.radius);
  const radius = pen ? PEN_RING : brushRadius;
  const spacing = pen ? PEN_STEP : Math.max(0.006, STROKE_SPACING * 0.65 * brushRadius);
  const ring = useRef<THREE.Mesh>(null);
  const ringMat = pen ? BRUSH_RING_MATS.inflate : BRUSH_RING_MATS[brushMode];

  const ownerId = flex.name;
  // Live draw / arrange preview points while dragging.
  const [livePts, setLivePts] = useState<THREE.Vector3[]>([]);
  const shownLivePts = active ? livePts : [];
  // Where draw/arrange strokes went, drawn until the garment is cut again with them.
  const [marksFor, setMarksFor] = useState<{ build: unknown; marks: THREE.Vector3[] }>({ build: rebuiltWith, marks: [] });
  const marks = marksFor.build === rebuiltWith ? marksFor.marks : [];
  const setMarks = (f: (m: THREE.Vector3[]) => THREE.Vector3[]) => setMarksFor((cur) => ({ build: rebuiltWith, marks: f(cur.build === rebuiltWith ? cur.marks : []) }));

  useEffect(() => {
    if (!active) {
      grab.current = null;
      if (node && activeStrokes.get(node.id)?.owner === ownerId) activeStrokes.delete(node.id);
      if (holdingOrbit.current) {
        holdingOrbit.current = false;
        setOrbitEnabled(true);
      }
    }
  }, [active, node, ownerId, setOrbitEnabled]);
  useEffect(() => () => {
    if (node && activeStrokes.get(node.id)?.owner === ownerId) activeStrokes.delete(node.id);
    if (holdingOrbit.current) {
      holdingOrbit.current = false;
      setOrbitEnabled(true);
    }
  }, [node, ownerId, setOrbitEnabled]);

  const local = (e: ThreeEvent<PointerEvent>) => e.object.worldToLocal(e.point.clone());
  const place = (e: ThreeEvent<PointerEvent>, at: THREE.Vector3) => {
    const r = ring.current;
    if (!r || !e.face) return;
    r.position.copy(at);
    _normalScratch.copy(e.face.normal).normalize();
    r.quaternion.setFromUnitVectors(Z, _normalScratch);
    r.visible = true;
  };

  // A pull from a drag: the grabbed point to where it was let go, through the way it went (ClothPull).
  const commitPull = () => {
    const g = grab.current;
    grab.current = null;
    releaseOrbit();
    if (!g || !node || g.path.length < 2) return;
    const world = garmentWorldMatrix(node.id);
    let cur: SceneNode | undefined;
    walkBodiesWorld(useStore.getState().sceneGraph?.nodes, (n) => { if (n.id === node.id) cur = n; });
    const cloth = cur?.cloth;
    if (!world || !cloth) return;
    const inv = world.clone().invert(), round = (v: number) => Math.round(v * 1e4) / 1e4;
    const inNode = (p: THREE.Vector3) => p.clone().applyMatrix4(inv).toArray().map(round) as [number, number, number];
    const via: [number, number, number][] = [];
    let last = g.path[0];
    for (const p of g.path.slice(1, -1)) if (p.distanceTo(last) >= ROUTE_STEP) { via.push(inNode(p)); last = p; }
    const pull: ClothPull = { piece: g.piece, at: g.at, to: inNode(g.path[g.path.length - 1]), ...(via.length ? { via } : {}) };
    setMarks((m) => [...m, ...g.path]);
    useStore.getState().updateNode(node.id, { cloth: { ...cloth, arrange: [...(cloth.arrange ?? []), pull] } } as Partial<SceneNode>);
  };
  // Where the pointer is on a drag plane (in the object's local Z-up frame).
  const projectOnPlane = (ev: PointerEvent, plane: THREE.Plane, obj: THREE.Object3D): THREE.Vector3 | null => {
    const r = gl.domElement.getBoundingClientRect();
    _ndc.set(((ev.clientX - r.left) / r.width) * 2 - 1, -((ev.clientY - r.top) / r.height) * 2 + 1);
    _raycaster.setFromCamera(_ndc, camera);
    const hit = _raycaster.ray.intersectPlane(plane, _planeHit);
    return hit ? obj.worldToLocal(hit.clone()) : null;
  };
  const onPlane = (ev: PointerEvent): THREE.Vector3 | null => {
    const g = grab.current;
    if (!g) return null;
    return projectOnPlane(ev, g.plane, g.obj);
  };
  const handHandlersRef = useRef({ onPlane, commitPull, releaseOrbit });
  useEffect(() => {
    handHandlersRef.current = { onPlane, commitPull, releaseOrbit };
  });
  useEffect(() => {
    if (!active || !hand) return;
    const move = (ev: PointerEvent) => {
      const g = grab.current, p = handHandlersRef.current.onPlane(ev);
      if (!g || !p) return;
      if (p.distanceTo(g.path[g.path.length - 1]) > 0.01) {
        g.path.push(p);
        setLivePts(g.path.slice());
      }
    };
    const up = () => { setLivePts([]); handHandlersRef.current.commitPull(); };
    const cancel = () => { grab.current = null; setLivePts([]); handHandlersRef.current.releaseOrbit(); };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
    window.addEventListener('blur', cancel);
    return () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cancel);
      window.removeEventListener('blur', cancel);
    };
  }, [active, hand]);

  // Grab-brush window pointermove so dragging smoothly pulls vertices off the initial hit plane.
  const grabBrushMove = (ev: PointerEvent) => {
    if (!node) return;
    const s = activeStrokes.get(node.id);
    if (!s || s.owner !== ownerId || s.kind !== 'sculpt' || !s.grabPlane || !s.grabObj || !s.grabPrev || !s.sculptStroke || !s.sculptFlexes || !s.basePos || !s.grabAnchor || !s.grabNormal) return;
    const cur = projectOnPlane(ev, s.grabPlane, s.grabObj);
    if (!cur) return;
    const delta: [number, number, number] = [cur.x - s.grabPrev.x, cur.y - s.grabPrev.y, cur.z - s.grabPrev.z];
    if (Math.hypot(delta[0], delta[1], delta[2]) < 0.0005) return;
    s.grabPrev.copy(cur);
    const st = useGarmentSculpt.getState();
    const changed = applyBrushDab(
      'grab',
      { center: s.grabAnchor, normal: s.grabNormal, delta, radius: st.radius, amount: st.strength },
      s.sculptStroke.mirror,
      s.sculptFlexes,
      s.basePos,
      st.offsets,
      s.sculptStroke,
      s.worldToGarment,
      s.garmentToWorld,
    );
    s.grabAnchor = [s.grabAnchor[0] + delta[0], s.grabAnchor[1] + delta[1], s.grabAnchor[2] + delta[2]];
    if (changed) st.bumpSession(node.id);
  };

  const commit = () => {
    if (hand || !node) return;
    const s = activeStrokes.get(node.id);
    if (!s || s.owner !== ownerId) return;
    activeStrokes.delete(node.id);
    setLivePts([]);
    releaseOrbit();
    if (s.kind === 'sculpt') {
      if (s.sculptStroke && s.sculptStroke.deltas.size > 0) {
        useGarmentSculpt.getState().commitStroke(node.id, s.sculptStroke);
      }
      return;
    }
    if (!node.cloth?.garment || !s.points.length) return;
    const fresh = useStore.getState().sceneGraph?.nodes;
    let cur: SceneNode | undefined;
    walkBodiesWorld(fresh, (n) => { if (n.id === node.id) cur = n; });
    const world = garmentWorldMatrix(node.id);
    const cloth = cur?.cloth, draft = cloth?.garment;
    if (!world || !cloth || !draft) return;
    const inv = world.clone().invert();
    const { mirror, curveKind } = useGarmentSculpt.getState();
    const pts = s.points.map((p) => p.clone().applyMatrix4(inv).toArray());
    // Drawn on a piece sewn on, it is that piece's line, not the garment's under it.
    const sep = flex.name.lastIndexOf('__');
    const on = flex.flat?.source ? flex.name.slice(sep + 2) : undefined;
    const curve = penCurve(pts, curveKind, mirror, (draft.curves ?? []).map((c) => c.name), on);
    if (!curve) return;
    const next = { ...draft, curves: [...(draft.curves ?? []), curve] };
    // The mirrored marks too, so both sides show what is coming.
    const shown = mirror ? [...s.points, ...pts.map((p) => new THREE.Vector3(-p[0], p[1], p[2]).applyMatrix4(world))] : s.points;
    setMarks((m) => [...m, ...shown]);
    useStore.getState().updateNode(node.id, { cloth: { ...cloth, garment: next } } as Partial<SceneNode>);
  };
  const strokeHandlersRef = useRef({ commit, releaseOrbit, grabBrushMove });
  useEffect(() => {
    strokeHandlersRef.current = { commit, releaseOrbit, grabBrushMove };
  });
  // The button can come up off the garment.
  useEffect(() => {
    if (!active) return;
    const move = (ev: PointerEvent) => strokeHandlersRef.current.grabBrushMove(ev);
    const up = () => strokeHandlersRef.current.commit();
    const cancel = () => {
      const s = node ? activeStrokes.get(node.id) : undefined;
      if (node && s?.owner === ownerId) {
        activeStrokes.delete(node.id);
        if (s.kind === 'sculpt') useGarmentSculpt.getState().revertPending();
      }
      setLivePts([]);
      strokeHandlersRef.current.releaseOrbit();
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
    window.addEventListener('blur', cancel);
    return () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cancel);
      window.removeEventListener('blur', cancel);
    };
  }, [active, node, ownerId]);

  const handlers = active ? {
    onPointerDown: (e: ThreeEvent<PointerEvent>) => {
      if (e.button !== 0) return;
      e.stopPropagation();
      if (hand) {
        // Grabbed by the nearest corner of the triangle under the pointer (either face of the slab).
        const at = local(e), N = flex.vertnum;
        const geo = (e.object as THREE.Mesh).geometry;
        const pos = geo.attributes.position as THREE.BufferAttribute;
        const cornerVert = geo.userData?.clothSlab?.cornerVert as Int32Array | undefined;
        const corners = e.face ? [e.face.a, e.face.b, e.face.c] : [];
        let best = -1, bd = Infinity;
        for (const c of corners) { const d = at.distanceToSquared(_cornerScratch.set(pos.getX(c), pos.getY(c), pos.getZ(c))); if (d < bd) { bd = d; best = cornerVert ? cornerVert[c] : c % N; } }
        const uv = best >= 0 ? flex.flat?.uv?.[best] : undefined;
        if (!uv) return;
        holdingOrbit.current = true;
        setOrbitEnabled(false);
        const facing = camera.getWorldDirection(new THREE.Vector3());
        const sep = flex.name.lastIndexOf('__');
        const piece = sep >= 0 ? flex.name.slice(sep + 2) : flex.name;
        grab.current = { piece, at: [uv[0], uv[1]], plane: new THREE.Plane().setFromNormalAndCoplanarPoint(facing, e.point.clone()), obj: e.object, path: [at] };
        setLivePts([at]);
        return;
      }
      if (!node) return;
      holdingOrbit.current = true;
      setOrbitEnabled(false);
      const at = local(e);
      place(e, at);

      if (pen) {
        const shared: SharedStroke = {
          owner: ownerId,
          kind: 'draw',
          points: [at],
          pull: false,
          onUpdate: (pts) => setLivePts(pts),
        };
        activeStrokes.set(node.id, shared);
        setLivePts([at]);
        return;
      }

      // Live 60 fps two-phase sculpt stroke
      const st = useGarmentSculpt.getState();
      if (st.sessionNodeId && st.sessionNodeId !== node.id) st.clearSession();
      const baseMode = st.brushMode;
      const mode: SculptBrushMode = e.shiftKey
        ? (baseMode === 'inflate' ? 'deflate' : baseMode === 'deflate' ? 'inflate' : baseMode)
        : baseMode;
      const liveData = useStore.getState().data as DataMirror | null;
      const basePos = liveData?.flexvert_xpos;
      if (!basePos) {
        releaseOrbit();
        return;
      }
      const flexes = garmentFlexesOf(node);
      const garmentToWorld = garmentWorldMatrix(node.id);
      const worldToGarment = garmentToWorld ? garmentToWorld.clone().invert() : null;
      const stroke: SculptSessionStroke = { id: nextStrokeId++, mode, mirror: st.mirror, deltas: new Map() };
      const normal: [number, number, number] = e.face
        ? [e.face.normal.x, e.face.normal.y, e.face.normal.z]
        : [0, -1, 0];
      const nLen = Math.hypot(normal[0], normal[1], normal[2]) || 1;
      normal[0] /= nLen; normal[1] /= nLen; normal[2] /= nLen;

      const shared: SharedStroke = {
        owner: ownerId,
        kind: 'sculpt',
        points: [at],
        pull: mode === 'deflate',
        onUpdate: () => {},
        sculptStroke: stroke,
        sculptFlexes: flexes,
        basePos,
        worldToGarment,
        garmentToWorld,
      };
      if (mode === 'grab') {
        const facing = camera.getWorldDirection(new THREE.Vector3());
        shared.grabPlane = new THREE.Plane().setFromNormalAndCoplanarPoint(facing, e.point.clone());
        shared.grabObj = e.object;
        shared.grabPrev = at.clone();
        shared.grabAnchor = [at.x, at.y, at.z];
        shared.grabNormal = normal;
      } else {
        const changed = applyBrushDab(
          mode,
          { center: [at.x, at.y, at.z], normal, radius: st.radius, amount: st.strength * 0.45 },
          st.mirror,
          flexes,
          basePos,
          st.offsets,
          stroke,
          worldToGarment,
          garmentToWorld,
        );
        if (changed) st.bumpSession(node.id);
      }
      activeStrokes.set(node.id, shared);
    },
    onPointerMove: (e: ThreeEvent<PointerEvent>) => {
      e.stopPropagation();
      const at = local(e);
      if (!hand) place(e, at);
      const s = node ? activeStrokes.get(node.id) : undefined;
      if (!s) return;
      if (s.kind === 'sculpt') {
        if (!s.sculptStroke || !s.sculptFlexes || !s.basePos || s.sculptStroke.mode === 'grab') return;
        const step = spacing, last = s.points[s.points.length - 1], d = last.distanceTo(at);
        if (d < step) return;
        const normal: [number, number, number] = e.face
          ? [e.face.normal.x, e.face.normal.y, e.face.normal.z]
          : [0, -1, 0];
        const nLen = Math.hypot(normal[0], normal[1], normal[2]) || 1;
        normal[0] /= nLen; normal[1] /= nLen; normal[2] /= nLen;
        const st = useGarmentSculpt.getState();
        let anyChanged = false;
        const dabAmount = st.strength * 0.28;
        for (let k = 1; k * step <= d; k++) {
          const pt = last.clone().lerp(at, (k * step) / d);
          s.points.push(pt);
          const changed = applyBrushDab(
            s.sculptStroke.mode,
            { center: [pt.x, pt.y, pt.z], normal, radius: st.radius, amount: dabAmount },
            s.sculptStroke.mirror,
            s.sculptFlexes,
            s.basePos,
            st.offsets,
            s.sculptStroke,
            s.worldToGarment,
            s.garmentToWorld,
          );
          if (changed) anyChanged = true;
        }
        if (anyChanged) st.bumpSession(node!.id);
        return;
      }
      const step = spacing, last = s.points[s.points.length - 1], d = last.distanceTo(at);
      // Evenly spaced along the drag, however fast it went.
      let added = false;
      for (let k = 1; k * step <= d; k++) { s.points.push(last.clone().lerp(at, (k * step) / d)); added = true; }
      if (added) s.onUpdate(s.points.slice());
    },
    onPointerOut: () => { if (ring.current) ring.current.visible = false; },
  } : {};

  const overlay = active || marks.length || shownLivePts.length ? (
    <>
      {active && !hand && <mesh ref={ring} geometry={RING_GEOM} material={ringMat} scale={radius} visible={false} renderOrder={10} />}
      {shownLivePts.map((p, i) => <mesh key={`l${i}`} geometry={MARK_GEOM} material={MARK_MAT} position={p} scale={0.0045} renderOrder={11} />)}
      {marks.map((p, i) => <mesh key={i} geometry={MARK_GEOM} material={MARK_MAT} position={p} scale={0.004} renderOrder={11} />)}
    </>
  ) : null;
  return { handlers, overlay };
}

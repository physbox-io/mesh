/**
 * Interactive 3D overlays for a selected garment's authored features:
 * - `draft.curves`: colored 3D polylines with draggable control handle spheres
 * - `draft.seams` & `draft.cuts`: translucent 3D plane previews oriented to their
 *   normal at their resolved point, emphasized when hovered in GarmentPlanesPanel
 * - `draft.darts`: 3D apex marker + dart direction ray
 *
 * Mounted inside ClothLayer's Z-up group (MuJoCo world space) and transformed by
 * `clothFrame` so coordinates match the garment's modeling frame directly.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useThree, type ThreeEvent } from '@react-three/fiber';
import * as THREE from 'three';
import { useStore } from '../../store/useStore';
import { useGarmentSculpt } from '../../store/garmentSculptStore';
import { useOrbitEnable } from './useOrbitEnable';
import { garmentWorldMatrix } from './useClothSculpt';
import { garmentForm } from '../../utils/cloth/garments';
import { resolveGarmentPoint } from '../../utils/cloth/garmentPoint';
import { walkBodiesWorld } from '../../utils/bodyWorld';
import type { GarmentCurve, GarmentDart, GarmentPlane } from '../../types/cloth';
import type { SceneNode } from '../../types/scene';

const CURVE_COLORS: Record<GarmentCurve['kind'], string> = {
  seam: '#a855f7',
  open: '#f59e0b',
  cut: '#ef4444',
  line: '#06b6d4',
};

const HANDLE_GEOM = new THREE.SphereGeometry(0.0085, 10, 8);
const DART_APEX_GEOM = new THREE.SphereGeometry(0.007, 10, 8);
const PLANE_GEOM = new THREE.PlaneGeometry(0.62, 0.62);
const Z_AXIS = new THREE.Vector3(0, 0, 1);

const _ndc = new THREE.Vector2();
const _raycaster = new THREE.Raycaster();
const _planeHit = new THREE.Vector3();

function planeQuaternion(normal: readonly number[]): THREE.Quaternion {
  const n = new THREE.Vector3(normal[0] ?? 0, normal[1] ?? 0, normal[2] ?? 1);
  if (n.lengthSq() < 1e-10) n.set(0, 0, 1);
  n.normalize();
  return new THREE.Quaternion().setFromUnitVectors(Z_AXIS, n);
}

/** A reusable 3D polyline helper rendered with Three.js `<line>` via primitive. */
function Polyline3D({ points, color, closed = false }: { points: [number, number, number][]; color: string; closed?: boolean }) {
  const obj = useMemo(() => {
    const pts = closed && points.length > 2 ? [...points, points[0]] : points;
    const positions = new Float32Array(pts.length * 3);
    for (let i = 0; i < pts.length; i++) {
      positions[3 * i] = pts[i][0];
      positions[3 * i + 1] = pts[i][1];
      positions[3 * i + 2] = pts[i][2];
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    const mat = new THREE.LineBasicMaterial({ color, depthTest: false, transparent: true, opacity: 0.9 });
    const line = new THREE.Line(geo, mat);
    line.renderOrder = 12;
    return line;
  }, [points, color, closed]);
  useEffect(() => () => {
    obj.geometry.dispose();
    (obj.material as THREE.Material).dispose();
  }, [obj]);
  return <primitive object={obj} />;
}

export function GarmentGizmos({ node }: { node: SceneNode }) {
  const showGizmos = useGarmentSculpt((s) => s.showGizmos);
  const highlightPlane = useGarmentSculpt((s) => s.highlightPlane);
  const nodes = useStore((s) => s.sceneGraph?.nodes);
  const { camera, gl } = useThree();
  const setOrbitEnabled = useOrbitEnable();

  const [drag, setDrag] = useState<{
    curveIdx: number;
    ptIdx: number;
    pos: [number, number, number];
  } | null>(null);
  const dragRef = useRef<{
    curveIdx: number;
    ptIdx: number;
    plane: THREE.Plane;
    invWorld: THREE.Matrix4;
    pos: [number, number, number];
  } | null>(null);

  const draft = node.cloth?.garment;

  const worldMat = useMemo(
    () => (draft ? garmentWorldMatrix(node.id, nodes) : null),
    [node.id, nodes, draft],
  );

  const form = useMemo(
    () => (draft && nodes ? garmentForm(draft, nodes) : undefined),
    [draft, nodes],
  );

  // Decompose garment world matrix into position/quaternion/scale for R3F <group>
  const groupTransform = useMemo(() => {
    if (!worldMat) return null;
    const position = new THREE.Vector3();
    const quaternion = new THREE.Quaternion();
    const scale = new THREE.Vector3();
    worldMat.decompose(position, quaternion, scale);
    return { position, quaternion, scale };
  }, [worldMat]);

  const isDragging = drag !== null;
  const nodeId = node.id;

  useEffect(() => {
    if (!isDragging) return;
    const onMove = (ev: PointerEvent) => {
      const d = dragRef.current;
      if (!d) return;
      const r = gl.domElement.getBoundingClientRect();
      _ndc.set(((ev.clientX - r.left) / r.width) * 2 - 1, -((ev.clientY - r.top) / r.height) * 2 + 1);
      _raycaster.setFromCamera(_ndc, camera);
      const hit = _raycaster.ray.intersectPlane(d.plane, _planeHit);
      if (!hit) return;
      // Convert Three Y-up world hit to Z-up group frame, then into garment frame
      const zUp = new THREE.Vector3(hit.x, -hit.z, hit.y).applyMatrix4(d.invWorld);
      const pos: [number, number, number] = [
        Math.round(zUp.x * 1e4) / 1e4,
        Math.round(zUp.y * 1e4) / 1e4,
        Math.round(zUp.z * 1e4) / 1e4,
      ];
      d.pos = pos;
      setDrag({ curveIdx: d.curveIdx, ptIdx: d.ptIdx, pos });
    };
    const onUp = () => {
      const d = dragRef.current;
      dragRef.current = null;
      setDrag(null);
      setOrbitEnabled(true);
      if (!d) return;
      let curNode: SceneNode | undefined;
      walkBodiesWorld(useStore.getState().sceneGraph?.nodes, (n) => { if (n.id === nodeId) curNode = n; });
      if (!curNode?.cloth?.garment) return;
      const curves = (curNode.cloth.garment.curves ?? []).map((c, ci) =>
        ci === d.curveIdx
          ? { ...c, points: c.points.map((pt, pi) => (pi === d.ptIdx ? d.pos : pt)) }
          : c,
      );
      useStore.getState().updateNode(nodeId, {
        cloth: { ...curNode.cloth, garment: { ...curNode.cloth.garment, curves } },
      } as Partial<SceneNode>);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      if (dragRef.current) {
        dragRef.current = null;
        setOrbitEnabled(true);
      }
    };
  }, [isDragging, camera, gl, nodeId, setOrbitEnabled]);

  if (!showGizmos || !draft || !groupTransform || !worldMat) return null;

  const curves = draft.curves ?? [];
  const seams = draft.seams ?? [];
  const cuts = draft.cuts ?? [];
  const darts: GarmentDart[] = Array.isArray(draft.darts) ? draft.darts : [];

  if (!curves.length && !seams.length && !cuts.length && !darts.length) return null;

  const startHandleDrag = (e: ThreeEvent<PointerEvent>, curveIdx: number, ptIdx: number, initPos: [number, number, number]) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    const facing = camera.getWorldDirection(new THREE.Vector3());
    const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(facing, e.point.clone());
    const invWorld = worldMat.clone().invert();
    dragRef.current = { curveIdx, ptIdx, plane, invWorld, pos: initPos };
    setOrbitEnabled(false);
    setDrag({ curveIdx, ptIdx, pos: initPos });
  };

  const renderPlane = (pl: GarmentPlane, kind: 'seam' | 'cut', index: number) => {
    const pt = resolveGarmentPoint(pl.point, form);
    const quat = planeQuaternion(pl.normal);
    const isHi = highlightPlane?.kind === kind && highlightPlane.index === index;
    const color = kind === 'cut' ? '#f43f5e' : '#6366f1';
    const opacity = isHi ? 0.32 : 0.12;
    const renderOne = (p: [number, number, number], q: THREE.Quaternion, key: string) => (
      <mesh key={key} geometry={PLANE_GEOM} position={p} quaternion={q} renderOrder={9}>
        <meshBasicMaterial color={color} transparent opacity={opacity} side={THREE.DoubleSide} depthWrite={false} />
      </mesh>
    );
    const items = [renderOne(pt, quat, `${kind}-${index}`)];
    if (pl.mirror) {
      const mPt: [number, number, number] = [-pt[0], pt[1], pt[2]];
      const mQuat = planeQuaternion([-(pl.normal[0] ?? 0), pl.normal[1] ?? 0, pl.normal[2] ?? 1]);
      items.push(renderOne(mPt, mQuat, `${kind}-${index}-m`));
    }
    return items;
  };

  return (
    <group
      position={groupTransform.position}
      quaternion={groupTransform.quaternion}
      scale={groupTransform.scale}
    >
      {/* Draggable 3D curve overlays */}
      {curves.map((c, ci) => {
        const pts: [number, number, number][] = c.points.map((pt, pi) => {
          if (drag && drag.curveIdx === ci && drag.ptIdx === pi) return drag.pos;
          return resolveGarmentPoint(pt, form);
        });
        const color = CURVE_COLORS[c.kind] ?? '#a855f7';
        // Decimate handle spheres on very dense curves so handles stay clean and grab-friendly
        const stride = pts.length > 16 ? Math.ceil(pts.length / 12) : 1;
        return (
          <group key={`curve-${ci}`}>
            {pts.length >= 2 && <Polyline3D points={pts} color={color} closed={c.closed} />}
            {c.mirror && pts.length >= 2 && (
              <Polyline3D points={pts.map((p) => [-p[0], p[1], p[2]])} color={color} closed={c.closed} />
            )}
            {pts.map((p, pi) => {
              if (pi !== 0 && pi !== pts.length - 1 && pi % stride !== 0) return null;
              const active = drag?.curveIdx === ci && drag.ptIdx === pi;
              return (
                <mesh
                  key={`ch-${ci}-${pi}`}
                  geometry={HANDLE_GEOM}
                  position={p}
                  scale={active ? 1.45 : 1}
                  renderOrder={13}
                  onPointerDown={(e) => startHandleDrag(e, ci, pi, p)}
                >
                  <meshBasicMaterial color={active ? '#ffffff' : color} depthTest={false} />
                </mesh>
              );
            })}
          </group>
        );
      })}

      {/* Translucent 3D seam & cut plane previews */}
      {seams.map((sm, i) => renderPlane(sm, 'seam', i))}
      {cuts.map((ct, i) => renderPlane(ct, 'cut', i))}

      {/* 3D dart apex & direction overlays */}
      {darts.map((d, di) => {
        const apex = resolveGarmentPoint(d.apex, form);
        let end: [number, number, number];
        if (d.to) {
          end = resolveGarmentPoint(d.to, form);
        } else {
          const dir = d.direction ?? [0, 0, -1];
          const dLen = Math.hypot(dir[0], dir[1], dir[2]) || 1;
          const len = d.length ?? 0.14;
          end = [
            apex[0] + (dir[0] / dLen) * len,
            apex[1] + (dir[1] / dLen) * len,
            apex[2] + (dir[2] / dLen) * len,
          ];
        }
        return (
          <group key={`dart-${di}`}>
            <mesh geometry={DART_APEX_GEOM} position={apex} renderOrder={13}>
              <meshBasicMaterial color="#10b981" depthTest={false} />
            </mesh>
            <Polyline3D points={[apex, end]} color="#10b981" />
            {d.mirror && (
              <>
                <mesh geometry={DART_APEX_GEOM} position={[-apex[0], apex[1], apex[2]]} renderOrder={13}>
                  <meshBasicMaterial color="#10b981" depthTest={false} />
                </mesh>
                <Polyline3D points={[[-apex[0], apex[1], apex[2]], [-end[0], end[1], end[2]]]} color="#10b981" />
              </>
            )}
          </group>
        );
      })}
    </group>
  );
}

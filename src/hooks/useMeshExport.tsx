import { useCallback, type RefObject } from 'react';
import * as THREE from 'three';
import { STLExporter } from 'three/examples/jsm/exporters/STLExporter.js';
import { isBoughtIn } from '../utils/boughtIn';
import { useStore } from '../store/useStore';
import { useDialogs } from '../store/dialogStore';
import type { SceneGraph, SceneNode } from '../types/scene';
import type { NoteCard } from '../utils/noteCards';
import { exportThreeMf, type ThreeMfMesh } from '../utils/threeMfExporter';
import { exportPrintFiles, printableParts } from '../utils/printExport';
import { zipStore } from '../utils/zipStore';
import { downloadBlob } from '../utils/downloadBlob';
import { exportBaseName } from '../utils/exportBaseName';
import { footprintGroups } from '../utils/footprintGroups';

/** Drops hidden bodies (and everything parented under them) from a scene graph copy. */
export function filterVisibleScene(graph: SceneGraph, hidden: ReadonlySet<string>): SceneGraph {
  if (hidden.size === 0) return graph;
  const keep = (nodes: SceneNode[]): SceneNode[] =>
    nodes
      .filter((n) => !hidden.has(n.id))
      .map((n) => (n.children?.length ? { ...n, children: keep(n.children) } : n));
  return { ...graph, nodes: keep(graph.nodes) };
}

/**
 * Human-readable mesh name for viewport exports (`node.name`, plus `geom.name`
 * when a body has multiple visible geoms) rather than an opaque internal `node.id`.
 */
export function resolveExportMeshLabel(
  node: SceneNode | undefined,
  ownerId: string | null,
  geomName: string | null,
  fallbackName: string,
): { name: string; objectName?: string } {
  if (!node) return { name: ownerId || fallbackName };
  const bodyLabel = node.name || node.id;
  const renderGeoms = (node.geoms ?? []).filter(
    (g) => g.role !== 'collision' && g.csg !== 'difference' && g.csg !== 'intersection' && g.csgDerived !== 'collider',
  );
  if (renderGeoms.length <= 1 || !geomName || geomName === `${node.id}_mesh`) {
    return { name: bodyLabel };
  }
  const escapedId = node.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const runMatch = geomName.match(new RegExp(`^${escapedId}_\\d+_(.+)$`));
  const rawGeom = runMatch
    ? runMatch[1].replace(/_/g, ' ').trim().replace(/^./, (c) => c.toUpperCase())
    : geomName;
  if (!rawGeom || rawGeom.toLowerCase() === bodyLabel.toLowerCase()) {
    return { name: bodyLabel, objectName: bodyLabel };
  }
  return { name: `${bodyLabel} (${rawGeom})`, objectName: bodyLabel };
}

/** The meshes of bodies printed apart, and each such body's meshes as one piece, for footprintGroups. */
function apartGroups(exportGroup: THREE.Object3D): { apart: number[]; joined: number[][] } {
  const apart: number[] = [];
  const byBody = new Map<string, number[]>();
  exportGroup.children.forEach((child, i) => {
    if (child.userData?.apart !== true) return;
    apart.push(i);
    const id = String(child.userData.object);
    byBody.set(id, [...(byBody.get(id) ?? []), i]);
  });
  return { apart, joined: [...byBody.values()] };
}

/**
 * For each body that prints apart, or sits under one that does, the id of the
 * outermost such body: a pin and everything nested under it are one object.
 */
function apartRoots(nodesById: ReadonlyMap<string, SceneNode>): Map<string, string> {
  const roots = new Map<string, string>();
  const parentOf = new Map<string, string>();
  for (const n of nodesById.values()) for (const c of n.children ?? []) parentOf.set(c.id, n.id);
  for (const id of nodesById.keys()) {
    let root: string | undefined;
    for (let at: string | undefined = id; at; at = parentOf.get(at)) {
      if (nodesById.get(at)?.printApart) root = at;
    }
    if (root) roots.set(id, root);
  }
  return roots;
}

/** What an exported mesh carries for the 3MF writer: its object's name, and the body it prints apart with. */
function exportUserData(label: { objectName?: string }, apartRoot: string | undefined): Record<string, unknown> {
  return {
    ...(label.objectName ? { objectName: label.objectName } : {}),
    ...(apartRoot ? { apart: true, object: apartRoot } : {}),
  };
}

/**
 * Writes what an export group holds as a 3MF and downloads it. Both halves of
 * the colour go in: per-corner colour for anything that renders the file, and
 * a filament slot per triangle for a slicer that prints it (see
 * utils/threeMfExporter). Returns false when the group holds no mesh.
 */
function writeGroup3mf(exportGroup: THREE.Object3D, fileName: string): boolean {
  const meshes: ThreeMfMesh[] = [];
  exportGroup.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    const material = mesh.material as THREE.MeshStandardMaterial;
    const position = mesh.geometry.getAttribute('position');
    if (!position) return;
    const color = mesh.geometry.getAttribute('color');
    meshes.push({
      name: mesh.name || 'part',
      positions: position.array as Float32Array,
      indices: (mesh.geometry.getIndex()?.array as Uint32Array | undefined) ?? null,
      // Present exactly when the body carries paint: the painted material is
      // white and holds the body's own colour in the attribute instead.
      colors: material.vertexColors && color ? (color.array as Float32Array) : null,
      baseColor: [material.color.r, material.color.g, material.color.b],
      ...(typeof mesh.userData?.objectName === 'string' ? { objectName: mesh.userData.objectName } : {}),
      // A body printed apart keeps its geoms together by its id, not by overlap.
      ...(mesh.userData?.apart === true && typeof mesh.userData.object === 'string' ? { apart: true, object: mesh.userData.object } : {}),
    });
  });
  if (!meshes.length) return false;

  const result = exportThreeMf(meshes);
  downloadBlob(new Blob([result.data.buffer as ArrayBuffer], { type: 'application/vnd.ms-package.3dmanufacturing-3dmodel+xml' }), fileName);

  // Said out loud because it is the one thing about the file a user cannot
  // see by looking at it: how many filaments the paint was reduced to.
  const slots = result.palette.filter(p => p.triangles > 0);
  if (slots.length > 1) {
    console.info(`[Export] 3MF written with ${slots.length} filament slots:`,
      slots.map(p => `${p.extruder}: ${p.hex} (${p.triangles} triangles)`).join(', '));
  }
  return true;
}

/**
 * STL and 3MF, made from what the viewport draws. `threeSceneRef` is the
 * three.js scene, captured inside the Canvas by SceneCapture.
 */
export function useMeshExport(threeSceneRef: RefObject<THREE.Scene | null>, noteCards: NoteCard[]) {
  const activePreset = useStore((s) => s.activePreset);
  const showNotice = useDialogs((s) => s.showNotice);
  const openDialog = useDialogs((s) => s.openDialog);
  const closeDialog = useDialogs((s) => s.closeDialog);
  const withExportGroup = useExportGroup(threeSceneRef);

  const baseName = useCallback(() => exportBaseName(noteCards, activePreset, useStore.getState().sceneGraph.name), [noteCards, activePreset]);

  const exportWholeSceneStl = useCallback(() => {
    withExportGroup('Export STL', (exportGroup) => {
      const exporter = new STLExporter();
      const result = exporter.parse(exportGroup, { binary: true }) as DataView;
      downloadBlob(new Blob([result.buffer as ArrayBuffer], { type: 'application/octet-stream' }), `${baseName()}.stl`);
    });
  }, [withExportGroup, baseName]);

  // An STL is one soup: the split sections in it stand assembled, as big as the
  // part that did not fit, and the size prompt scales them all by one section.
  // So sections go out as a file each, stood the way they print, at true size.
  const exportStl = useCallback(() => {
    const { sceneGraph: graph, hiddenNodeIds } = useStore.getState();
    const hidden = new Set(hiddenNodeIds);
    let posed = 0;
    const walk = (nodes: SceneNode[]) => {
      for (const n of nodes) {
        if (hidden.has(n.id)) continue;
        if (n.printPose) posed++;
        walk(n.children || []);
      }
    };
    walk(graph.nodes);
    if (!posed) { exportWholeSceneStl(); return; }
    openDialog({
      title: `Export ${posed} split section${posed === 1 ? '' : 's'} as STLs to print?`,
      confirmLabel: 'One STL each',
      cancelLabel: 'Export scene as-is',
      body: (
        <>
          <p>Each part goes in a file of its own, at true size, and each split section is stood the way it prints. They come in one zip.</p>
          <p>Choose “Export scene as-is” for the whole scene in one STL, in its current pose.</p>
        </>
      ),
      onConfirm: () => {
        closeDialog();
        const result = exportPrintFiles(filterVisibleScene(graph, hidden), { format: 'stl', separate: true });
        if (!result.files.length) {
          showNotice('Nothing to export', 'There are no printable parts in the scene to export.');
          return;
        }
        const zip = zipStore(result.files.map((f) => ({ path: f.name, data: f.bytes })));
        downloadBlob(new Blob([zip.buffer as ArrayBuffer], { type: 'application/zip' }), `${baseName()}_stl.zip`);
      },
      onCancel: () => {
        closeDialog();
        exportWholeSceneStl();
      },
    });
  }, [exportWholeSceneStl, baseName, openDialog, closeDialog, showNotice]);

  /**
   * The same model, in the format that can carry what it looks like.
   *
   * Both halves of the colour go in — per-corner colour for anything that
   * renders the file, and a filament slot per triangle for a slicer that
   * prints it. See utils/threeMfExporter.
   */
  const exportWholeScene3mf = useCallback(() => {
    withExportGroup('Export 3MF', (exportGroup) => {
      if (!writeGroup3mf(exportGroup, `${baseName()}.3mf`)) {
        showNotice('Nothing to export', 'There are no visible 3D parts in the scene to export.');
      }
    });
  }, [withExportGroup, baseName, showNotice]);

  const export3mf = useCallback(() => {
    // Sections made by Split for Print know which way up they print. When
    // there are some, offer the print job — each section stood that way, the
    // rest of the scene as it stands, all laid out on the bed — rather than the
    // scene as it is placed. No size prompt for those: they were cut to fit
    // this bed, and rescaling would undo that. The plate is built from the
    // graph (utils/printExport), the same file physics_export_print writes, so
    // paint and every part's volumes go with it.
    const { sceneGraph: graph, printBed, hiddenNodeIds } = useStore.getState();
    const hidden = new Set(hiddenNodeIds);
    let posed = 0;
    // Generated molds lie in the scene as they close and pour, each insert in
    // its holder. To print, every holder, insert and insert piece is an object
    // of its own, laid out on the bed.
    const molds: SceneNode[] = [];
    const walk = (nodes: SceneNode[]) => {
      for (const n of nodes) {
        if (hidden.has(n.id)) continue;
        if (n.printPose) posed++;
        if (n.simulation?.kind === 'mold' && (n.geoms?.length ?? 0) > 0) molds.push(n);
        walk(n.children || []);
      }
    };
    walk(graph.nodes);
    const visibleScene = filterVisibleScene(graph, hidden);
    if (molds.length) {
      const moldCount = printableParts(visibleScene, molds.map((n) => n.id), true).parts.length || molds.length;
      openDialog({
        title: posed
          ? `Lay out the mold's ${moldCount} printed part${moldCount === 1 ? '' : 's'} and ${posed} split section${posed === 1 ? '' : 's'} on the print bed?`
          : `Lay out the mold's ${moldCount} printed part${moldCount === 1 ? '' : 's'} on the print bed?`,
        confirmLabel: 'Lay out on bed',
        cancelLabel: 'Export scene as-is',
        body: (
          <>
            <p>
              Each printed part or multi-material assembly of {molds.length === 1 ? (molds[0].name || 'the mold') : `the ${molds.length} molds`}{posed ? `, ${posed === 1 ? 'the split section' : `the ${posed} split sections`} stood the way ${posed === 1 ? 'it prints' : 'they print'},` : ''} and any other visible parts in the scene are arranged across the <strong>{printBed.widthMm} × {printBed.depthMm} mm</strong> bed.
            </p>
            <p>Choose “Export scene as-is” to export the whole scene as it is placed instead.</p>
          </>
        ),
        onConfirm: () => {
          closeDialog();
          const result = exportPrintFiles(visibleScene, { format: '3mf', plate: true, bed: printBed, moldParts: true });
          const file = result.files[0];
          if (!file) {
            showNotice('Nothing to export', 'There are no printable parts in the scene to export.');
            return;
          }
          downloadBlob(new Blob([file.bytes.buffer as ArrayBuffer], { type: 'application/vnd.ms-package.3dmanufacturing-3dmodel+xml' }), `${baseName()}_mold_plate.3mf`);
        },
        onCancel: () => {
          closeDialog();
          exportWholeScene3mf();
        },
      });
      return;
    }
    if (posed) {
      openDialog({
        title: `Lay out ${posed} split section${posed === 1 ? '' : 's'} on the print bed?`,
        confirmLabel: 'Lay out on bed',
        cancelLabel: 'Export scene as-is',
        body: (
          <>
            <p>
              Each split section will be stood the way it prints and, with the scene's other parts,
              arranged across the <strong>{printBed.widthMm} × {printBed.depthMm} mm</strong> bed.
            </p>
            <p>Choose “Export scene as-is” to export the whole scene in its current pose instead.</p>
          </>
        ),
        onConfirm: () => {
          closeDialog();
          const result = exportPrintFiles(visibleScene, { format: '3mf', plate: true, bed: printBed });
          const file = result.files[0];
          if (!file) {
            showNotice('Nothing to export', 'There are no printable parts in the scene to export.');
            return;
          }
          downloadBlob(new Blob([file.bytes.buffer as ArrayBuffer], { type: 'application/vnd.ms-package.3dmanufacturing-3dmodel+xml' }), `${baseName()}_plate.3mf`);
        },
        onCancel: () => {
          closeDialog();
          exportWholeScene3mf();
        },
      });
      return;
    }

    exportWholeScene3mf();
  }, [exportWholeScene3mf, baseName, openDialog, closeDialog, showNotice]);

  return { exportStl, export3mf };
}

/** Reverses triangle winding when a negative-determinant mirror transform is baked into geometry. */
function flipGeometryWinding(geo: THREE.BufferGeometry): void {
  const index = geo.getIndex();
  if (index) {
    const arr = index.array as Uint16Array | Uint32Array;
    for (let i = 0; i + 2 < arr.length; i += 3) {
      const tmp = arr[i + 1];
      arr[i + 1] = arr[i + 2];
      arr[i + 2] = tmp;
    }
    index.needsUpdate = true;
    return;
  }
  const pos = geo.getAttribute('position');
  if (!pos) return;
  for (const attr of Object.values(geo.attributes)) {
    if (!(attr instanceof THREE.BufferAttribute)) continue;
    const itemSize = attr.itemSize;
    const arr = attr.array as Float32Array;
    for (let v = 0; v + 2 < pos.count; v += 3) {
      const a = (v + 1) * itemSize;
      const b = (v + 2) * itemSize;
      for (let k = 0; k < itemSize; k++) {
        const tmp = arr[a + k];
        arr[a + k] = arr[b + k];
        arr[b + k] = tmp;
      }
    }
    attr.needsUpdate = true;
  }
}

export interface CollectExportOptions {
  nodesById: ReadonlyMap<string, SceneNode>;
  bought: ReadonlySet<string>;
  hidden: ReadonlySet<string>;
  only?: ReadonlySet<string>;
}

/**
 * Walks a Three.js scene and collects printable world-baked meshes into a flat
 * group, skipping overlays, water/pulley helpers, background objects, hidden
 * and bought-in parts, and flipping triangle winding whenever a baked world
 * transform has a negative determinant.
 */
export function collectExportGroup(
  scene: THREE.Object3D,
  { nodesById, bought, hidden, only }: CollectExportOptions,
): { exportGroup: THREE.Group; meshBoxes: THREE.Box3[]; bbox: THREE.Box3; longestPartDim: number } {
  const findNodeId = (obj: THREE.Object3D): string | null => {
    for (let cur: THREE.Object3D | null = obj; cur; cur = cur.parent) {
      if (typeof cur.userData?.bodyId === 'string') return cur.userData.bodyId;
    }
    let cur: THREE.Object3D | null = obj;
    while (cur) {
      if (cur.name) return cur.name;
      cur = cur.parent;
    }
    return null;
  };

  const findGeomName = (obj: THREE.Object3D): string | null => {
    for (let cur: THREE.Object3D | null = obj; cur; cur = cur.parent) {
      if (typeof cur.userData?.geomName === 'string') return cur.userData.geomName;
      if (typeof cur.userData?.bodyId === 'string') return obj.name || null;
    }
    return null;
  };

  const isExcludedObj = (obj: THREE.Object3D): boolean => {
    for (let cur: THREE.Object3D | null = obj; cur; cur = cur.parent) {
      if (cur.userData?.skipExport || cur.userData?.isOverlay || cur.userData?.isBackground) return true;
    }
    return false;
  };

  const ownedByOnly = (obj: THREE.Object3D) => {
    for (let cur: THREE.Object3D | null = obj; cur; cur = cur.parent) {
      if (only!.has(cur.name) || (typeof cur.userData?.bodyId === 'string' && only!.has(cur.userData.bodyId))) return true;
    }
    return false;
  };

  const exportGroup = new THREE.Group();
  const meshBoxes: THREE.Box3[] = [];
  let ungroupedIdx = 0;

  const apartRootOf = apartRoots(nodesById);
  scene.traverse((obj) => {
    if (!(obj as THREE.Mesh).isMesh) return;
    if (isExcludedObj(obj)) return;
    // An instanced mesh is owned instance by instance; see below.
    if (only && !(obj as THREE.InstancedMesh).isInstancedMesh && !ownedByOnly(obj)) return;
    const owner = findNodeId(obj);
    if (owner && (bought.has(owner) || hidden.has(owner))) return;
    const mesh = obj as THREE.Mesh;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    const standard = mats.find(m => (m as THREE.MeshStandardMaterial).isMeshStandardMaterial) as THREE.MeshStandardMaterial | undefined;
    // Only lit surfaces are the model. The brush ring, the CSG ghosts and the
    // shadow catcher are all basic/shadow materials and stay out of the file.
    if (!standard) return;
    // Nor is a surface drawn only from behind: the lattice and sculpt tools'
    // shading of a body's inside, so a hole in it reads as one. Exported, it
    // was every triangle of the body a second time.
    if (standard.side === THREE.BackSide) return;
    mesh.updateWorldMatrix(true, false);
    /*
     * Static boxes are drawn as one InstancedMesh: a unit cube, placed per
     * instance. Taken as an ordinary mesh it went out as that unit cube - one
     * metre on a side at the origin, every real box missing, and the size
     * prompt scaling the parts against it. So each instance goes out as a
     * box of its own, owned by its body and in its colour. A hidden one is
     * drawn at zero scale and stays out.
     */
    const instanced = mesh as THREE.InstancedMesh;
    if (instanced.isInstancedMesh) {
      const owners = (instanced.userData?.nodeIds ?? []) as (string | undefined)[];
      const geomNames = (instanced.userData?.geomNames ?? []) as (string | undefined)[];
      const placed = new THREE.Matrix4();
      for (let i = 0; i < instanced.count; i++) {
        instanced.getMatrixAt(i, placed);
        if (Math.abs(placed.determinant()) < 1e-18) continue;
        const instanceOwner = owners[i];
        if (instanceOwner && (bought.has(instanceOwner) || hidden.has(instanceOwner))) continue;
        if (only && !(instanceOwner && only.has(instanceOwner))) continue;
        const worldMat = placed.premultiply(instanced.matrixWorld);
        const geo = instanced.geometry.clone().applyMatrix4(worldMat);
        if (worldMat.determinant() < 0) flipGeometryWinding(geo);
        const material = standard.clone();
        material.wireframe = false;
        if (instanced.instanceColor) instanced.getColorAt(i, material.color);
        const exported = new THREE.Mesh(geo, material);
        const label = resolveExportMeshLabel(
          instanceOwner ? nodesById.get(instanceOwner) : undefined,
          instanceOwner ?? null,
          geomNames[i] ?? null,
          `part_${ungroupedIdx++}`,
        );
        exported.name = label.name;
        exported.userData = exportUserData(label, instanceOwner ? apartRootOf.get(instanceOwner) : undefined);
        exportGroup.add(exported);
        meshBoxes.push(new THREE.Box3().setFromBufferAttribute(geo.attributes.position as THREE.BufferAttribute));
      }
      return;
    }
    const geo = mesh.geometry.clone().applyMatrix4(mesh.matrixWorld);
    if (mesh.matrixWorld.determinant() < 0) flipGeometryWinding(geo);
    // The material is cloned so that turning the viewport to wireframe does
    // not export a wireframe — that is a way of looking at the model, not a
    // property of it.
    const material = standard.clone();
    material.wireframe = false;
    const exported = new THREE.Mesh(geo, material);
    const label = resolveExportMeshLabel(
      owner ? nodesById.get(owner) : undefined,
      owner,
      findGeomName(mesh),
      mesh.name || `part_${ungroupedIdx++}`,
    );
    exported.name = label.name;
    exported.userData = exportUserData(label, owner ? apartRootOf.get(owner) : undefined);
    exportGroup.add(exported);
    meshBoxes.push(new THREE.Box3().setFromBufferAttribute(geo.attributes.position as THREE.BufferAttribute));
  });

  const bbox = new THREE.Box3().setFromObject(exportGroup);
  let longestPartDim = 0;
  if (meshBoxes.length > 0) {
    // Three.js is Y-up here, so the bed is X and Z; 10 µm, in metres, as the 3MF writer's 0.01 mm.
    const pieceOf = footprintGroups(
      meshBoxes.map((b) => ({ min: b.min.toArray(), max: b.max.toArray() })),
      { axes: [0, 2], minOverlap: 1e-5, ...apartGroups(exportGroup) },
    );
    const pieceBoxes = new Map<number, THREE.Box3>();
    meshBoxes.forEach((box, i) => {
      const piece = pieceBoxes.get(pieceOf[i]);
      if (piece) piece.union(box);
      else pieceBoxes.set(pieceOf[i], box.clone());
    });
    for (const pieceBox of pieceBoxes.values()) {
      const size = pieceBox.getSize(new THREE.Vector3());
      longestPartDim = Math.max(longestPartDim, size.x, size.y, size.z);
    }
  }
  return { exportGroup, meshBoxes, bbox, longestPartDim };
}

/**
 * Scales the Y-up export group to millimetres, converts it to Z-up, centres X
 * and Y about the origin, and rests the lowest point squarely on the build
 * plate (`Z = 0`) instead of half below the bed.
 */
export function applyExportPlacement(exportGroup: THREE.Group, bbox: THREE.Box3, scale: number): void {
  const center = bbox.getCenter(new THREE.Vector3());
  // Under +90° about X, Three.js Y-up (x, y, z) maps to Z-up (x, -z, y), so
  // shifting by -bbox.min.y puts Z-up minZ at 0 while X and Y stay centred.
  const transform = new THREE.Matrix4()
    .makeRotationX(Math.PI / 2)
    .multiply(new THREE.Matrix4().makeScale(scale, scale, scale))
    .multiply(new THREE.Matrix4().makeTranslation(-center.x, -bbox.min.y, -center.z));
  for (const child of exportGroup.children) {
    (child as THREE.Mesh).geometry.applyMatrix4(transform);
  }
}

/**
 * The scene, as meshes ready to be written to a file.
 *
 * Shared by every mesh export rather than copied per format: they all want
 * the same thing — world-space geometry, scaled to a real size, Z-up — and
 * the only difference between them is what gets written afterwards. Materials
 * come along, because two of the three formats can carry colour and the one
 * that cannot simply ignores them.
 *
 * Prompts with the in-app export size modal when parts have positive size.
 * With `only`, just the meshes drawn for those bodies go in.
 */
function useExportGroup(threeSceneRef: RefObject<THREE.Scene | null>) {
  const showNotice = useDialogs((s) => s.showNotice);
  const promptScale = useDialogs((s) => s.promptScale);

  return useCallback((title: string, onReady: (exportGroup: THREE.Group) => void, only?: ReadonlySet<string>) => {
    const scene = threeSceneRef.current;
    if (!scene) {
      showNotice('Scene not ready', 'Wait for the 3D scene to finish loading before exporting.');
      return;
    }

    // Bought, not made: a bearing or a screw in the part is drawn, but not printed.
    const bought = new Set<string>();
    const nodesById = new Map<string, SceneNode>();
    const hidden = new Set(useStore.getState().hiddenNodeIds);
    const indexNodes = (nodes: SceneNode[]) => {
      for (const n of nodes) {
        nodesById.set(n.id, n);
        if (isBoughtIn(n)) bought.add(n.id);
        indexNodes(n.children || []);
      }
    };
    indexNodes(useStore.getState().sceneGraph.nodes);

    const { exportGroup, bbox, longestPartDim } = collectExportGroup(scene, {
      nodesById,
      bought,
      hidden,
      only,
    });

    if (exportGroup.children.length === 0) {
      showNotice('Nothing to export', only
        ? 'Nothing is drawn for this part yet, so there is nothing to export.'
        : 'There are no visible 3D parts in the scene to export.');
      return;
    }

    // Normalize: fit the LONGEST SINGLE PART's longest side to a user-specified
    // target in mm (not the combined bounding box of everything visible),
    // centred in X/Y on the build plate (Z = 0) and converted from Three.js
    // Y-up to the Z-up convention STL/3MF slicers expect.
    if (longestPartDim > 0) {
      const defaultMm = Math.round(longestPartDim * 1000).toString();
      promptScale({
        title,
        value: defaultMm,
        onConfirm: (targetMm) => {
          applyExportPlacement(exportGroup, bbox, targetMm / longestPartDim);
          onReady(exportGroup);
        },
      });
      return;
    }

    onReady(exportGroup);
  }, [threeSceneRef, showNotice, promptScale]);
}

/**
 * STL of one body, and every body below it in the tree, as the viewport draws
 * it — for the inspector's Export STL. Named after the body.
 */
export function useNodeStlExport(threeSceneRef: RefObject<THREE.Scene | null>) {
  const withExportGroup = useExportGroup(threeSceneRef);
  return useCallback((node: SceneNode) => {
    const ids = new Set<string>();
    const walk = (n: SceneNode) => { ids.add(n.id); (n.children || []).forEach(walk); };
    walk(node);
    withExportGroup(`Export ${node.name || node.id} as STL`, (exportGroup) => {
      const exporter = new STLExporter();
      const result = exporter.parse(exportGroup, { binary: true }) as DataView;
      downloadBlob(new Blob([result.buffer as ArrayBuffer], { type: 'application/octet-stream' }), `${node.name || node.id}.stl`);
    }, ids);
  }, [withExportGroup]);
}

/**
 * 3MF of one body, and every body below it in the tree — for the inspector's
 * Export 3MF. Each body keeps its own colour and filament slot, so a part with
 * inlays nested under it comes out as one multi-colour print. Named after the body.
 */
export function useNode3mfExport(threeSceneRef: RefObject<THREE.Scene | null>) {
  const withExportGroup = useExportGroup(threeSceneRef);
  const showNotice = useDialogs((s) => s.showNotice);
  return useCallback((node: SceneNode) => {
    const ids = new Set<string>();
    const walk = (n: SceneNode) => { ids.add(n.id); (n.children || []).forEach(walk); };
    walk(node);
    withExportGroup(`Export ${node.name || node.id} as 3MF`, (exportGroup) => {
      if (!writeGroup3mf(exportGroup, `${node.name || node.id}.3mf`)) {
        showNotice('Nothing to export', 'This part has nothing visible to export.');
      }
    }, ids);
  }, [withExportGroup, showNotice]);
}

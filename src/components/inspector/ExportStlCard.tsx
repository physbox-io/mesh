import type { RefObject } from 'react';
import type * as THREE from 'three';
import { Printer, Trash2 } from 'lucide-react';
import { useStore } from '../../store/useStore';
import { useNode3mfExport, useNodeStlExport } from '../../hooks/useMeshExport';
import type { SceneNode } from '../../types/scene';

/**
 * Export STL | Export 3MF for this part alone — and the parts nested under it —
 * as the viewport draws it, so an OpenSCAD body, a boolean, a sculpt and a
 * plain box all export the same way. The 3MF keeps each body's colour as its
 * own filament slot, for a multi-colour part (inlays nested under a body).
 * The bottom bar's STL and 3MF write the whole scene.
 */
export function ExportStlCard({ node, threeSceneRef }: { node: SceneNode; threeSceneRef: RefObject<THREE.Scene | null> }) {
  const exportNodeStl = useNodeStlExport(threeSceneRef);
  const exportNode3mf = useNode3mfExport(threeSceneRef);
  const updateNode = useStore((s) => s.updateNode);
  const half = 'flex items-center justify-center gap-2 flex-1 py-2 text-xs font-semibold text-emerald-700 bg-emerald-50 hover:bg-emerald-100 transition-colors cursor-pointer';
  return (
    <div className="flex flex-col gap-1">
    <div className="flex w-full border border-emerald-200 hover:border-emerald-300 rounded-lg overflow-hidden shadow-sm divide-x divide-emerald-200">
      <button
        onClick={() => exportNodeStl(node)}
        className={half}
        title="Download this part on its own as a binary STL, in millimetres, Z up"
      >
        <Printer className="w-4 h-4" /> Export STL
      </button>
      <button
        onClick={() => exportNode3mf(node)}
        className={half}
        title="Download this part and the parts nested under it as a 3MF, each body's colour on its own filament slot, for multi-colour printing"
      >
        <Printer className="w-4 h-4" /> Export 3MF
      </button>
    </div>
    <label
      className="flex items-center gap-1.5 text-[11px] text-slate-600 dark:text-slate-300 cursor-pointer select-none"
      title="In a 3MF, print this body as an object of its own even where it stands on another, such as a loose pin on a pattern"
    >
      <input
        type="checkbox"
        checked={!!node.printApart}
        onChange={(e) => updateNode(node.id, { printApart: e.target.checked ? true : undefined }, true)}
        className="w-3.5 h-3.5 rounded accent-emerald-600 cursor-pointer"
      />
      Separate print object
    </label>
    </div>
  );
}

/** Export STL / 3MF and Delete Shape / Delete Component, together under the part's name. */
export function PartActions({ node, threeSceneRef }: { node: SceneNode; threeSceneRef: RefObject<THREE.Scene | null> }) {
  const deleteNode = useStore((s) => s.deleteNode);
  const deleteNodeGeom = useStore((s) => s.deleteNodeGeom);
  const setActiveGeomIndex = useStore((s) => s.setActiveGeomIndex);
  const geomFocused = useStore((s) => s.geomFocused);
  const activeGeomIndex = useStore((s) => s.activeGeomIndex);

  const focusedGeom = geomFocused && node.geoms && activeGeomIndex >= 0 && activeGeomIndex < node.geoms.length
    ? node.geoms[activeGeomIndex]
    : null;
  const hwGroup = focusedGeom?.hardware?.group;
  const canDeleteFocusedGeom = !!focusedGeom && (node.geoms ?? []).filter(
    (g, idx) => idx !== activeGeomIndex && !(hwGroup && g.hardware?.group === hwGroup) && !g.csgDerived && g.csg !== 'difference',
  ).length >= 1;

  return (
    <div className="flex flex-col gap-1.5">
      <ExportStlCard node={node} threeSceneRef={threeSceneRef} />
      {canDeleteFocusedGeom && focusedGeom && (
        <button
          onClick={() => {
            deleteNodeGeom(node.id, activeGeomIndex);
            setActiveGeomIndex(0, false);
          }}
          className="flex items-center justify-center gap-2 w-full py-2 border border-amber-300 dark:border-amber-800 rounded-lg text-xs font-semibold text-amber-800 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/40 hover:bg-amber-100 dark:hover:bg-amber-900/50 transition-colors shadow-sm cursor-pointer"
        >
          <Trash2 className="w-4 h-4" /> Delete Shape ({focusedGeom.name || `Geom ${activeGeomIndex + 1}`})
        </button>
      )}
      <button
        onClick={() => deleteNode(node.id)}
        className="flex items-center justify-center gap-2 w-full py-2 border border-red-200 rounded-lg text-xs font-semibold text-red-600 bg-red-50 hover:bg-red-100 hover:border-red-300 transition-colors shadow-sm cursor-pointer"
      >
        <Trash2 className="w-4 h-4" /> Delete Component
      </button>
    </div>
  );
}

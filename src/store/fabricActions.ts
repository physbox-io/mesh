// ---------------------------------------------------------------------------
// The scene's own fabrics (SceneGraph.fabrics): defined, redefined and
// removed as one undo step each, every cloth naming one rebuilt with it.
// ---------------------------------------------------------------------------

import type { SceneFabric } from '../types/cloth';
import type { SceneGraph } from '../types/scene';
import { withFabric } from '../utils/cloth/clothFabrics';
import type { SliceDeps } from './sliceDeps';

export interface FabricActions {
  /** Defines a fabric of the scene's own, or redefines the one of its name (checked first: normalizeSceneFabric). */
  setSceneFabric: (fabric: SceneFabric) => void;
  /** Removes one of the scene's own fabrics by name. */
  removeSceneFabric: (name: string) => void;
}

export function fabricActions({ set, get }: SliceDeps): FabricActions {
  const write = (fabrics: SceneFabric[]) => {
    get().prepareForDiscreteChange();
    const scene: SceneGraph = { ...get().sceneGraph, fabrics: fabrics.length ? fabrics : undefined };
    set({ sceneGraph: scene });
    void get().recompile(scene, undefined, false);
  };
  return {
    setSceneFabric: (fabric) => {
      const now = get().sceneGraph.fabrics;
      if (JSON.stringify(now?.find((f) => f.name === fabric.name)) === JSON.stringify(fabric)) return;
      write(withFabric(now, fabric));
    },
    removeSceneFabric: (name) => {
      const now = get().sceneGraph.fabrics ?? [];
      if (!now.some((f) => f.name === name)) return;
      write(now.filter((f) => f.name !== name));
    },
  };
}

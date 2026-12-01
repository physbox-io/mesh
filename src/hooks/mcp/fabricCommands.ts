// Fabrics over MCP: every fabric a cloth can name with its numbers, and the
// scene's own defined, changed and removed, as the Texture tab's fabric
// editor does. Thickness in millimetres; the rest SI as stored.

import type { McpCommands } from './types';
import type { ClothMaterial, ClothMaterialName, SceneFabric } from '../../types/cloth';
import { useStore } from '../../store/useStore';
import { CLOTH_MATERIALS } from '../../utils/cloth/clothMesh';
import { FABRIC_INFO } from '../../utils/cloth/clothFabricData';
import { capEase } from '../../utils/cloth/garmentFullness';
import { fabricUsers, normalizeSceneFabric, resolveBaseFabricLook, resolveSceneFabric } from '../../utils/cloth/clothFabrics';
import { MATERIAL_UNITS, SCENE_FABRIC_UNITS } from '../../utils/cloth/clothUnits';
import { convertByTable, metresToMm, mmToMetres } from '../../utils/unitTable';

const numbersMm = (m: Partial<ClothMaterial>) => convertByTable(m, MATERIAL_UNITS, metresToMm);
const withCapEase = (m: ClothMaterial) => ({ ...numbersMm(m), capEase: +capEase(m).toFixed(4) });

/** One of the scene's fabrics as MCP gives it: as defined, in full, and what uses it. */
export function sceneFabricReply(f: SceneFabric) {
  const { base: _b, look, ...resolved } = resolveSceneFabric(f);
  return {
    ...convertByTable(f, SCENE_FABRIC_UNITS, metresToMm),
    resolved: { ...withCapEase(resolved), look },
    usedBy: fabricUsers(useStore.getState().sceneGraph.nodes, f.name),
  };
}

export const fabricCommands: McpCommands = {
  LIST_FABRICS: async (msg, { store }) => {
    const own = (store.sceneGraph.fabrics ?? []).map(sceneFabricReply);
    if (typeof msg.name === 'string' && msg.name) {
      const name = msg.name;
      const mine = own.find((f) => f.name === name);
      if (mine) return { ok: true, fabric: mine };
      if (!Object.hasOwn(CLOTH_MATERIALS, name)) return { ok: false, error: `No fabric '${name}'.` };
      const b = name as ClothMaterialName;
      return { ok: true, fabric: { name: b, ...FABRIC_INFO[b], builtIn: true, ...withCapEase(CLOTH_MATERIALS[b]), look: resolveBaseFabricLook(b) } };
    }
    return {
      ok: true,
      builtIn: (Object.keys(CLOTH_MATERIALS) as ClothMaterialName[]).map((b) => ({ name: b, ...FABRIC_INFO[b], ...withCapEase(CLOTH_MATERIALS[b]), look: resolveBaseFabricLook(b) })),
      scene: own,
    };
  },

  SET_FABRIC: async (msg) => {
    const store = useStore.getState();
    const name = typeof msg.name === 'string' ? msg.name.trim() : '';
    if (msg.remove === true) {
      if (!(store.sceneGraph.fabrics ?? []).some((f) => f.name === name)) return { ok: false, error: `The scene has no fabric '${name}'.` };
      const users = fabricUsers(store.sceneGraph.nodes, name);
      if (users.length) return { ok: false, error: `Fabric '${name}' is used by ${users.join(', ')}: give them another fabric first.` };
      store.removeSceneFabric(name);
      return { ok: true, removed: name, scene: (useStore.getState().sceneGraph.fabrics ?? []).map((f) => f.name) };
    }
    const raw = {
      name,
      base: msg.base,
      overrides: msg.overrides == null ? msg.overrides : convertByTable(msg.overrides as Partial<ClothMaterial>, MATERIAL_UNITS, mmToMetres),
      look: msg.look,
    };
    const r = normalizeSceneFabric(raw, store.sceneGraph.fabrics);
    if ('error' in r) return { ok: false, error: r.error };
    const existed = (store.sceneGraph.fabrics ?? []).some((f) => f.name === r.fabric.name);
    store.setSceneFabric(r.fabric);
    return { ok: true, [existed ? 'updated' : 'defined']: r.fabric.name, fabric: sceneFabricReply(r.fabric) };
  },
};

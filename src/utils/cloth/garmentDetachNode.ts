/**
 * Detaching on a garment body as the scene has it: the editor's "Detach to
 * edit" and MCP's physics_detach_piece, one way. A piece sewn on is read off
 * the garment's model as built (the modelling pool's, never made on the
 * main thread); the plan's darts need only the draft and the form.
 */

import type { GarmentDraft, SceneFabric } from '../../types/cloth';
import { fabricTable, specFabric } from './clothFabrics';
import type { SceneNode } from '../../types/scene';
import { modelForReadBack } from './clothReadBack';
import { clothInputs } from './clothInputs';
import { modelClothAside } from './clothModelClient';
import { clothWorldMatrix } from './clothFrame';
import { garmentForm } from './garments';
import { detachDarts, detachInserts, detachPieces } from './garmentDetach';
import { garmentPlan } from './garmentPlan';

export interface NodeDetach {
  draft: GarmentDraft;
  /** The pieces now sewn on of their own, or the darts now the draft's own. */
  pieces: string[];
  /** What was taken off the draft for them (`darts` for the plan's darts). */
  sources: string[];
}

/** The garment's fabric as it is cut (the scene's own `fabrics` among them): what its plan darts for. */
const cutFabric = (node: SceneNode, fabrics?: readonly SceneFabric[]) => specFabric({ ...node.cloth!, sceneFabrics: fabricTable(fabrics) });

/** The plan's own darts on this garment, by name; `fabrics` the scene's own. */
export function planDarts(node: SceneNode, scene: SceneNode[], fabrics?: readonly SceneFabric[]): string[] {
  const draft = node.cloth?.garment, form = draft && garmentForm(draft, scene);
  if (!draft || !form) return [];
  try { return (garmentPlan(draft, form, node.cloth?.layer ?? 0, cutFabric(node, fabrics)).autoDarts ?? []).map((d) => d.name); } catch { return []; }
}

/** The plan's own inserts on this garment (a woven cut-on sleeve's gussets), by name. */
export function planInserts(node: SceneNode, scene: SceneNode[], fabrics?: readonly SceneFabric[]): string[] {
  const draft = node.cloth?.garment, form = draft && garmentForm(draft, scene);
  if (!draft || !form || draft.inserts === false) return [];
  const own = Array.isArray(draft.inserts) ? draft.inserts.map((o) => o.name) : [];
  try { return (garmentPlan(draft, form, node.cloth?.layer ?? 0, cutFabric(node, fabrics)).autoInserts ?? []).map((a) => a.name).filter((n) => !own.includes(n)); } catch { return []; }
}

/**
 * `which`: a piece sewn on (by its name, or what made it: `collar`, `pockets.0`),
 * `darts` for all the plan's darts, or one of them by name; `inserts` for all
 * the plan's inserts, or one of them by name.
 */
export async function detachOnNode(node: SceneNode, scene: SceneNode[], which: string, fabrics?: readonly SceneFabric[]): Promise<NodeDetach> {
  const draft = node.cloth?.garment;
  if (!draft) throw new Error(`'${node.name || node.id}' is not a garment.`);
  const form = garmentForm(draft, scene);
  if (!form) throw new Error(`the garment '${node.name || node.id}' is fitted to '${draft.fitTo}', which is not a body form here.`);
  const layer = node.cloth?.layer ?? 0;
  const inserts = planInserts(node, scene, fabrics);
  if (which === 'inserts' || inserts.includes(which)) {
    const r = detachInserts(draft, form, layer, which === 'inserts' ? undefined : [which], cutFabric(node, fabrics));
    return { draft: r.draft, pieces: r.inserts, sources: ['inserts'] };
  }
  const darts = planDarts(node, scene, fabrics);
  if (which === 'darts' || darts.includes(which)) {
    const r = detachDarts(draft, form, layer, which === 'darts' ? undefined : [which], cutFabric(node, fabrics));
    return { draft: r.draft, pieces: r.darts, sources: ['darts'] };
  }
  let model = modelForReadBack(node, scene, fabrics);
  if (!model && typeof Worker !== 'undefined') {
    const input = clothInputs(scene, fabrics).find((c) => c.node === node || (c.node.name || c.node.id) === (node.name || node.id));
    const targetNode = input?.node ?? node;
    const targetWorld = (input?.world ?? clothWorldMatrix(scene, node)).elements.slice();
    model = await modelClothAside(targetNode, targetWorld, scene);
  }
  if (!model) throw new Error(`'${node.name || node.id}' is still being modelled: detach again once it is built.`);
  const inverse = clothWorldMatrix(scene, node).clone().invert().elements;
  const toForm = (p: number[]) => {
    const e = inverse, w = e[3] * p[0] + e[7] * p[1] + e[11] * p[2] + e[15];
    return [0, 1, 2].map((r) => (e[r] * p[0] + e[r + 4] * p[1] + e[r + 8] * p[2] + e[r + 12]) / w);
  };
  return detachPieces(draft, model, node.name || node.id, which, toForm, form, layer);
}

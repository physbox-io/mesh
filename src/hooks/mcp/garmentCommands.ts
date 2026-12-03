// ---------------------------------------------------------------------------
// MCP commands for garments: detaching what a garment's settings make (its
// collar, lapels, pockets, belt, button stands, the plan's darts and inserts)
// into pieces, darts and inserts of its own, as the editor's "Detach to edit" does; and
// sewing a shape on along one of its lines, as the editor's "Sew on" does.
// ---------------------------------------------------------------------------

import { clothWarningsFor } from '../../store/clothStatus';
import { detachOnNode } from '../../utils/cloth/garmentDetachNode';
import { sewOnNode, type SewOnRequest } from '../../utils/cloth/garmentSewOn';
import { findNodeInScene, type Msg } from './bridgeUtils';
import type { McpCommands } from './types';

/** A shape's settings that are lengths: mm over MCP, metres in the draft. */
const SEW_ON_LENGTHS = ['length', 'end', 'ease', 'height', 'depth', 'panel', 'face', 'cuff', 'width', 'bend', 'tail', 'size'];

export const garmentCommands: McpCommands = {
  SEW_ON: async (msg, { store, toId }) => {
    const { targetId, shape, along, options } = msg as Msg<{ targetId: string; shape: SewOnRequest['shape']; along: string; options?: Record<string, unknown> }>;
    if (!targetId) throw new Error('Missing id');
    const id = String(toId(targetId));
    const node = findNodeInScene(store.sceneGraph.nodes, id);
    if (!node?.cloth?.garment) throw new Error(`No garment with id '${targetId}'`);
    const o: Record<string, unknown> = { ...(options ?? {}) };
    for (const k of SEW_ON_LENGTHS) if (typeof o[k] === 'number') o[k] = (o[k] as number) / 1000;
    const r = await sewOnNode(node, store.sceneGraph.nodes, { shape, along, options: o }, store.sceneGraph.fabrics);
    store.updateNode(node.id, { cloth: { ...node.cloth, garment: r.draft } });
    const cloth = clothWarningsFor([node.name || node.id]);
    return { ok: true, attached: r.attached, ...(cloth.length ? { clothWarnings: cloth } : {}) };
  },
  DETACH_PIECE: async (msg, { store, toId }) => {
    const { targetId, piece } = msg as Msg<{ targetId: string; piece: string }>;
    if (!targetId) throw new Error('Missing id');
    if (typeof piece !== 'string' || !piece) throw new Error("Missing piece: a piece sewn on (by name, or what made it: 'collar', 'pockets.0'), 'darts', or one of the plan's darts by name; 'inserts', or one of the plan's inserts by name.");
    const id = String(toId(targetId));
    const node = findNodeInScene(store.sceneGraph.nodes, id);
    if (!node?.cloth) throw new Error(`No garment with id '${targetId}'`);
    const r = await detachOnNode(node, store.sceneGraph.nodes, piece, store.sceneGraph.fabrics);
    // One edit: one undo step.
    store.updateNode(node.id, { cloth: { ...node.cloth, garment: r.draft } });
    const cloth = clothWarningsFor([node.name || node.id]);
    return {
      ok: true,
      ...(r.sources[0] === 'darts' ? { darts: r.pieces } : r.sources[0] === 'inserts' ? { inserts: r.pieces } : { attached: r.pieces }),
      removed: r.sources,
      ...(cloth.length ? { clothWarnings: cloth } : {}),
    };
  },
};

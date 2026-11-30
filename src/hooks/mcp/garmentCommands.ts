// ---------------------------------------------------------------------------
// MCP commands for garments: detaching what a garment's settings make (its
// collar, lapels, pockets, belt, button stands, the plan's darts and inserts)
// into pieces, darts and inserts of its own, as the editor's "Detach to edit" does.
// ---------------------------------------------------------------------------

import { clothWarningsFor } from '../../store/clothStatus';
import { detachOnNode } from '../../utils/cloth/garmentDetachNode';
import { findNodeInScene, type Msg } from './bridgeUtils';
import type { McpCommands } from './types';

export const garmentCommands: McpCommands = {
  DETACH_PIECE: async (msg, { store, toId }) => {
    const { targetId, piece } = msg as Msg<{ targetId: string; piece: string }>;
    if (!targetId) throw new Error('Missing id');
    if (typeof piece !== 'string' || !piece) throw new Error("Missing piece: a piece sewn on (by name, or what made it: 'collar', 'pockets.0'), 'darts', or one of the plan's darts by name; 'inserts', or one of the plan's inserts by name.");
    const id = String(toId(targetId));
    const node = findNodeInScene(store.sceneGraph.nodes, id);
    if (!node?.cloth) throw new Error(`No garment with id '${targetId}'`);
    const r = detachOnNode(node, store.sceneGraph.nodes, piece, store.sceneGraph.fabrics);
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

// The messages between utils/cloth/clothModelClient.ts and workers/clothModelWorker.ts.
// One file imported by both sides, so a changed shape is a type error.

import type { SceneNode } from '../types/scene';
import type { ClothModel } from '../utils/cloth/clothModel';
import type { FlatPiece, FlattenTask } from '../utils/cloth/garmentFlatten';

/** One cloth to model, one panel to flatten on an idle slot, or the fan-out results for a batch. */
export type ClothModelRequest =
  | { type: 'MODEL'; id: number; node: SceneNode; world: number[]; nodes: SceneNode[] }
  | { type: 'FLATTEN_PANEL'; id: number; task: FlattenTask }
  | { type: 'FLATTEN_BATCH_RESULT'; batchId: number; flats: FlatPiece[] | null };

export type ClothModelResponse =
  | { type: 'MODELLED'; id: number; model: ClothModel }
  | { type: 'FLATTENED'; id: number; flat: FlatPiece }
  | { type: 'FLATTEN_BATCH'; id: number; batchId: number; tasks: FlattenTask[] }
  | { type: 'FAILED'; id: number; error: string };

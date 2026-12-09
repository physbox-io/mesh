// Messages exchanged between utils/tetFemWorkerClient.ts and workers/tetFemWorker.ts.
//
// Shared protocol module imported by both sides so any message-shape drift is a
// compile-time type error rather than a silent runtime no-op.

import type { SceneNode } from '../types/scene';
import type {
  TetFemMaterialSpec,
  TetFemModalOptions,
  TetFemModalResult,
} from '../utils/acoustics/tetFemModal';

export type TetFemRequest = {
  type: 'SOLVE';
  id: number;
  cacheKey: string;
  node: SceneNode;
  material: TetFemMaterialSpec;
  options?: TetFemModalOptions;
};

export type TetFemResponse =
  | { type: 'SOLVED'; id: number; cacheKey: string; result: TetFemModalResult | null }
  | { type: 'FAILED'; id: number; cacheKey: string; error: string };

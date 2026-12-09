/// <reference lib="webworker" />

// Off-main-thread 3D Tetrahedral Linear Elasticity FEM Modal Eigensolver.
//
// Runs `solve3DTetFemModes` in a dedicated Web Worker so sculpted meshes,
// asymmetric CSG castings, tuning forks, irregular plates, and hollow shells
// compute real 3D flexural/torsional/shell modes without stalling the UI or
// audio thread. `utils/acoustics/tetFemModal.ts` remains Worker-free so unit
// tests and Node environments can invoke it directly.

import { solve3DTetFemModes } from '../utils/acoustics/tetFemModal';
import type { TetFemRequest, TetFemResponse } from './tetFemProtocol';
import { collectTransferables } from './transferables';

const scope = self as unknown as DedicatedWorkerGlobalScope;
const post = (msg: TetFemResponse, transfer: Transferable[] = []) => scope.postMessage(msg, transfer);

self.onmessage = (evt: MessageEvent<TetFemRequest>) => {
  const msg = evt.data;
  if (msg.type !== 'SOLVE') return;
  try {
    // Always bypass worker-local cache because output TypedArrays are transferred
    // zero-copy back to the main thread (which owns the shared LRU cache).
    const result = solve3DTetFemModes(msg.node, msg.material, {
      ...msg.options,
      noCache: true,
    });
    const transfer = result ? collectTransferables(result) : [];
    post({ type: 'SOLVED', id: msg.id, cacheKey: msg.cacheKey, result }, transfer);
  } catch (err) {
    post({
      type: 'FAILED',
      id: msg.id,
      cacheKey: msg.cacheKey,
      error: err instanceof Error ? err.message : String(err),
    });
  }
};

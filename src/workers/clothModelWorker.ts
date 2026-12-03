/// <reference lib="webworker" />

// One cloth's model (clothModel: a garment's shell, cut and flattened, or
// plain pieces meshed), off the physics worker: a scene's garments are
// modelled side by side on a few of these (clothModelClient), where the
// physics worker modelled them one after another, answering nothing meanwhile.
// When a single complex garment is modelled while other pool slots are idle,
// its independent panel ARAP flattens fan out across those idle slots.

import * as THREE from 'three';
import { clothModelAsync } from '../utils/cloth/clothModel';
import { runFlattenTask, type FlatPiece, type FlattenTask } from '../utils/cloth/garmentFlatten';
import type { ClothModelRequest, ClothModelResponse } from './clothModelProtocol';
import { collectTransferables } from './transferables';

const post = (msg: ClothModelResponse, transfer: Transferable[] = []) =>
  (self as unknown as DedicatedWorkerGlobalScope).postMessage(msg, transfer);

let batchSeq = 0;
const pendingBatches = new Map<number, (flats: FlatPiece[] | null) => void>();

function requestFlattenBatch(jobId: number, tasks: FlattenTask[]): Promise<FlatPiece[] | null> {
  const batchId = ++batchSeq;
  return new Promise((resolve) => {
    pendingBatches.set(batchId, resolve);
    post({ type: 'FLATTEN_BATCH', id: jobId, batchId, tasks });
  });
}

self.onmessage = (evt: MessageEvent<ClothModelRequest>) => {
  const msg = evt.data;
  if (msg.type === 'FLATTEN_BATCH_RESULT') {
    const done = pendingBatches.get(msg.batchId);
    if (done) {
      pendingBatches.delete(msg.batchId);
      done(msg.flats);
    }
    return;
  }
  if (msg.type === 'FLATTEN_PANEL') {
    try {
      const flat = runFlattenTask(msg.task);
      post({ type: 'FLATTENED', id: msg.id, flat });
    } catch (err) {
      post({ type: 'FAILED', id: msg.id, error: err instanceof Error ? err.message : String(err) });
    }
    return;
  }
  void (async () => {
    try {
      const model = await clothModelAsync(
        msg.node,
        new THREE.Matrix4().fromArray(msg.world),
        msg.nodes,
        (tasks) => requestFlattenBatch(msg.id, tasks),
      );
      post({ type: 'MODELLED', id: msg.id, model }, collectTransferables(model));
    } catch (err) {
      post({ type: 'FAILED', id: msg.id, error: err instanceof Error ? err.message : String(err) });
    }
  })();
};

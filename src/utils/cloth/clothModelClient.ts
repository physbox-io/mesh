/**
 * A scene's cloth models, made on a small pool of workers
 * (workers/clothModelWorker.ts) side by side before a build, and kept here
 * by their `exact` key (clothInputs) to hand to the physics worker with the
 * build (PhysicsWorkerClient.build). The physics worker used to model every
 * garment itself, one after another, answering nothing meanwhile; and lost
 * them all when it was recycled.
 *
 * When a single garment is being modelled and other pool slots are idle, its
 * independent panel ARAP flattens fan out across those idle workers.
 *
 * Under Node there is no Worker: nothing is modelled here, and the physics
 * worker's own fallback (clothWorld) models what it is not given.
 */

import type { SceneGraph, SceneNode } from '../../types/scene';
import type { ClothModel } from './clothModel';
import type { FlatPiece, FlattenTask } from './garmentFlatten';
import { clothInputs } from './clothInputs';
import type { ClothModelRequest, ClothModelResponse } from '../../workers/clothModelProtocol';

/** As many as the physics worker's cache holds (clothWorld MODEL_CACHE_SIZE). */
const CACHE_SIZE = 24;
/** A garment is seconds. Past this the worker is wedged on the job. */
const TIMEOUT_MS = 180_000;

const cache = new Map<string, ClothModel>();
const remember = (exact: string, m: ClothModel) => {
  cache.delete(exact);
  cache.set(exact, m);
  while (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value!);
};

interface ModelJob {
  kind: 'MODEL';
  id: number;
  exact: string;
  req: Extract<ClothModelRequest, { type: 'MODEL' }>;
  done: (m: ClothModel | null) => void;
  /** Modelled for one use (a size it is graded to): not cached, not handed to the physics worker. */
  aside?: boolean;
}

interface FlattenBatch {
  owner: Slot;
  ownerJobId: number;
  batchId: number;
  remaining: number;
  results: (FlatPiece | null)[];
  failed: boolean;
}

interface FlattenJob {
  kind: 'FLATTEN';
  id: number;
  batch: FlattenBatch;
  index: number;
  req: Extract<ClothModelRequest, { type: 'FLATTEN_PANEL' }>;
}

type SlotJob = ModelJob | FlattenJob;
interface Slot { worker: Worker; job: SlotJob | null; timer: ReturnType<typeof setTimeout> | null }

const slots: Slot[] = [];
const queue: ModelJob[] = [];
const flattenQueue: FlattenJob[] = [];
const activeBatches = new Set<FlattenBatch>();
const pending = new Map<string, Promise<ClothModel | null>>();
let seq = 0;

const poolSize = () => Math.max(1, Math.min(4, ((typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 4) - 2));

function completeFlattenItem(batch: FlattenBatch, index: number, flat: FlatPiece | null) {
  if (!flat) batch.failed = true;
  else batch.results[index] = flat;
  batch.remaining--;
  if (batch.remaining > 0) return;
  activeBatches.delete(batch);
  if (batch.owner.job?.kind === 'MODEL' && batch.owner.job.id === batch.ownerJobId && slots.includes(batch.owner)) {
    try {
      batch.owner.worker.postMessage({
        type: 'FLATTEN_BATCH_RESULT',
        batchId: batch.batchId,
        flats: batch.failed ? null : (batch.results as FlatPiece[]),
      } satisfies ClothModelRequest);
    } catch {
      // Owner worker already gone.
    }
  }
}

function drop(slot: Slot) {
  slot.worker.onmessage = null; slot.worker.onerror = null; slot.worker.onmessageerror = null;
  slot.worker.terminate();
  if (slot.timer) clearTimeout(slot.timer);
  const i = slots.indexOf(slot);
  if (i >= 0) slots.splice(i, 1);
  // Cancel any flatten batches owned by this dropped slot.
  for (const b of activeBatches) {
    if (b.owner === slot) {
      b.failed = true;
      activeBatches.delete(b);
    }
  }
}

function finish(slot: Slot, model: ClothModel | null, flat: FlatPiece | null = null) {
  const job = slot.job;
  slot.job = null;
  if (slot.timer) { clearTimeout(slot.timer); slot.timer = null; }
  if (job) {
    if (job.kind === 'MODEL') {
      if (model && !job.aside) remember(job.exact, model);
      if (!job.aside) pending.delete(job.exact);
      job.done(model);
    } else {
      completeFlattenItem(job.batch, job.index, flat);
    }
  }
  pump();
}

function handleFlattenBatch(owner: Slot, jobId: number, batchId: number, tasks: FlattenTask[]) {
  const busyModels = slots.filter((s) => s.job?.kind === 'MODEL').length;
  const availableHelpers = poolSize() - busyModels;
  if (availableHelpers <= 0 || tasks.length < 2) {
    try {
      owner.worker.postMessage({ type: 'FLATTEN_BATCH_RESULT', batchId, flats: null } satisfies ClothModelRequest);
    } catch { /* ignore */ }
    return;
  }
  const batch: FlattenBatch = {
    owner,
    ownerJobId: jobId,
    batchId,
    remaining: tasks.length,
    results: new Array<FlatPiece | null>(tasks.length).fill(null),
    failed: false,
  };
  activeBatches.add(batch);
  for (let i = 0; i < tasks.length; i++) {
    const id = ++seq;
    flattenQueue.push({ kind: 'FLATTEN', id, batch, index: i, req: { type: 'FLATTEN_PANEL', id, task: tasks[i] } });
  }
  pump();
}

function spawn(): Slot | null {
  try {
    const slot: Slot = { worker: new Worker(new URL('../../workers/clothModelWorker.ts', import.meta.url), { type: 'module' }), job: null, timer: null };
    slot.worker.onmessage = (evt: MessageEvent<ClothModelResponse>) => {
      const msg = evt.data;
      if (msg.type === 'FLATTEN_BATCH') {
        if (slot.job?.kind === 'MODEL' && slot.job.id === msg.id) {
          handleFlattenBatch(slot, msg.id, msg.batchId, msg.tasks);
        }
        return;
      }
      if (!slot.job || slot.job.id !== msg.id) return;
      if (slot.job.kind === 'MODEL') {
        finish(slot, msg.type === 'MODELLED' ? msg.model : null);
      } else {
        finish(slot, null, msg.type === 'FLATTENED' ? msg.flat : null);
      }
    };
    // Broken: what it was doing falls back to the physics worker (or local flatten), the rest go on without it.
    slot.worker.onerror = slot.worker.onmessageerror = () => { drop(slot); finish(slot, null, null); };
    slots.push(slot);
    return slot;
  } catch {
    return null;
  }
}

function dispatch(slot: Slot, job: SlotJob) {
  slot.job = job;
  slot.timer = setTimeout(() => { drop(slot); finish(slot, null, null); }, TIMEOUT_MS);
  try {
    slot.worker.postMessage(job.req);
  } catch {
    drop(slot);
    finish(slot, null, null);
  }
}

function pump() {
  // Prioritize panel flatten subtasks so active MODEL jobs never deadlock waiting on helpers.
  while (flattenQueue.length) {
    const job = flattenQueue[0];
    if (!activeBatches.has(job.batch)) { flattenQueue.shift(); continue; }
    const slot = slots.find((s) => !s.job) ?? (slots.length < poolSize() ? spawn() : null);
    if (!slot) return;
    flattenQueue.shift();
    dispatch(slot, job);
  }
  while (queue.length) {
    // While a flatten batch is active, keep at least 1 slot available for flatten subtasks.
    const maxModels = activeBatches.size > 0 ? Math.max(1, poolSize() - 1) : poolSize();
    const busyModels = slots.filter((s) => s.job?.kind === 'MODEL').length;
    if (busyModels >= maxModels) return;
    const slot = slots.find((s) => !s.job) ?? (slots.length < poolSize() ? spawn() : null);
    if (!slot) return;
    const job = queue.shift()!;
    dispatch(slot, job);
  }
}

/**
 * Models every cloth of `graph` (as the physics worker gets it, meshes
 * stripped) that is not modelled already, side by side; resolves when all
 * are, or have failed (the physics worker then models those itself).
 * Modelling queued for an earlier call and not wanted by this one is
 * dropped: a slider dragged queues an edit at every step.
 */
export async function modelClothsForBuild(graph: SceneGraph): Promise<void> {
  if (typeof Worker === 'undefined') return;
  const inputs = clothInputs(graph.nodes, graph.fabrics);
  const wanted = new Set(inputs.map((c) => c.exact));
  for (let i = queue.length - 1; i >= 0; i--) {
    if (wanted.has(queue[i].exact) || queue[i].aside) continue;
    const [job] = queue.splice(i, 1);
    pending.delete(job.exact);
    job.done(null);
  }
  const waits: Promise<unknown>[] = [];
  for (const { node, world, exact } of inputs) {
    if (cache.has(exact)) { remember(exact, cache.get(exact)!); continue; }
    let p = pending.get(exact);
    if (!p) {
      const id = ++seq;
      p = new Promise<ClothModel | null>((done) => {
        queue.push({ kind: 'MODEL', id, exact, done, req: { type: 'MODEL', id, node, world: Array.from(world.elements), nodes: graph.nodes } });
      });
      pending.set(exact, p);
    }
    waits.push(p);
  }
  pump();
  await Promise.all(waits);
}

/**
 * The models of `graph`'s cloths made here that the physics worker behind
 * `sent` has not been given yet (`sent` is that worker's own record, oldest
 * first; marked as they go, and kept to what its cache holds).
 */
export function clothModelsToSend(graph: SceneGraph, sent: Set<string>): [string, ClothModel][] {
  if (!cache.size) return [];
  const out: [string, ClothModel][] = [];
  for (const { exact } of clothInputs(graph.nodes, graph.fabrics)) {
    const m = cache.get(exact);
    if (!m) continue;
    if (!sent.has(exact)) out.push([exact, m]);
    sent.delete(exact);
    sent.add(exact);
  }
  while (sent.size > CACHE_SIZE) sent.delete(sent.values().next().value!);
  return out;
}

/** The model of a cloth by its `exact` key (clothInputs), if it was made here. */
export function cachedClothModel(exact: string): ClothModel | undefined {
  return cache.get(exact);
}

/**
 * One cloth modelled on the pool for a single use (a pattern graded to
 * another size, or a detach cache miss): queued beside a build's without
 * dropping it, and kept out of the cache so the scene's own models stay.
 * Null under Node (no Worker), or when the pool could not.
 */
export function modelClothAside(node: SceneNode, world: number[], nodes: SceneNode[]): Promise<ClothModel | null> {
  if (typeof Worker === 'undefined') return Promise.resolve(null);
  return new Promise<ClothModel | null>((done) => {
    const id = ++seq;
    queue.push({ kind: 'MODEL', id, exact: `aside:${id}`, done, aside: true, req: { type: 'MODEL', id, node, world, nodes } });
    pump();
  });
}

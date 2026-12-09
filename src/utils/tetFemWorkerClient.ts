// Off-main-thread client for the 3D Tet-FEM Modal Eigensolver worker.
//
// Features:
// - Deduplicates concurrent requests by deterministic (geometry + material + options) cacheKey.
// - Cancels stale queued/in-flight solves for the same `node.id` whenever its geometry or
//   material changes (e.g. during live Sculpt strokes or material edits).
// - Runs one job at a time in a single reusable Web Worker so per-job timeouts are exact and
//   memory stays bounded; terminates and respawns on timeout or worker error.
// - Falls back gracefully to an asynchronous inline solve in non-Worker / Node environments.
// - Populates the shared `tetFemModal` LRU cache (bumping `getTetFemCacheVersion()`) and
//   notifies upgrade listeners so cached `BodyModalProfile`s hot-upgrade on the next strike.

import type { SceneNode } from '../types/scene';
import {
  computeTetFemCacheKey,
  getCachedTetFemModes,
  setCachedTetFemModes,
  solve3DTetFemModes,
  type TetFemMaterialSpec,
  type TetFemModalOptions,
  type TetFemModalResult,
} from './acoustics/tetFemModal';
import type { TetFemRequest, TetFemResponse } from '../workers/tetFemProtocol';

/** Generous per-job timeout once dispatched to the worker (typical solve: 40-250 ms). */
export const TET_FEM_TIMEOUT_MS = 15_000;

/** Minimal Worker surface needed by the client (tests can inject a mock). */
export interface TetFemWorkerLike {
  postMessage(msg: TetFemRequest): void;
  terminate(): void;
  onmessage: ((evt: MessageEvent<TetFemResponse>) => void) | null;
  onerror: ((evt: unknown) => void) | null;
}

type UpgradeListener = (cacheKey: string, result: TetFemModalResult) => void;

interface PendingJob {
  cacheKey: string;
  nodeId: string;
  node: SceneNode;
  material: TetFemMaterialSpec;
  options?: TetFemModalOptions;
  cancelled: boolean;
  settled: boolean;
  promise: Promise<TetFemModalResult | null>;
  resolve: (value: TetFemModalResult | null) => void;
}

const defaultSpawn = (): TetFemWorkerLike | null => {
  if (typeof Worker === 'undefined') return null;
  try {
    return new Worker(new URL('../workers/tetFemWorker.ts', import.meta.url), {
      type: 'module',
    }) as unknown as TetFemWorkerLike;
  } catch {
    return null;
  }
};

let spawn: () => TetFemWorkerLike | null = defaultSpawn;
let customFactorySet = false;
let worker: TetFemWorkerLike | null = null;
let seq = 0;
const queue: PendingJob[] = [];
const inFlightByKey = new Map<string, PendingJob>();
let running: { id: number; job: PendingJob; timer: ReturnType<typeof setTimeout> } | null = null;
const upgradeListeners = new Set<UpgradeListener>();

function settleJob(job: PendingJob, value: TetFemModalResult | null): void {
  if (job.settled) return;
  job.settled = true;
  if (inFlightByKey.get(job.cacheKey) === job) {
    inFlightByKey.delete(job.cacheKey);
  }
  job.resolve(value);
}

function notifyUpgrade(cacheKey: string, result: TetFemModalResult): void {
  for (const listener of upgradeListeners) {
    try {
      listener(cacheKey, result);
    } catch {
      // Listener errors must never disrupt the worker queue.
    }
  }
}

function stopWorker(): void {
  if (!worker) return;
  worker.onmessage = null;
  worker.onerror = null;
  try {
    worker.terminate();
  } catch {
    // Ignore termination errors on already-closed workers.
  }
  worker = null;
}

function finishRunning(id: number, result: TetFemModalResult | null): void {
  if (!running || running.id !== id) return;
  const { job, timer } = running;
  clearTimeout(timer);
  running = null;

  if (!job.cancelled && result) {
    setCachedTetFemModes(job.cacheKey, result);
    settleJob(job, result);
    notifyUpgrade(job.cacheKey, result);
  } else {
    settleJob(job, null);
  }

  pump();
}

function ensureWorker(): TetFemWorkerLike | null {
  if (worker) return worker;
  const w = spawn();
  if (!w) return null;
  w.onmessage = (evt: MessageEvent<TetFemResponse>) => {
    if (worker !== w) return;
    const msg = evt.data;
    if (msg.type === 'SOLVED') {
      finishRunning(msg.id, msg.result);
    } else {
      finishRunning(msg.id, null);
    }
  };
  w.onerror = () => {
    if (worker !== w) return;
    const failedId = running?.id;
    stopWorker();
    if (failedId !== undefined) {
      finishRunning(failedId, null);
    }
  };
  worker = w;
  return w;
}

function pump(): void {
  if (running || queue.length === 0) return;

  // Skip any jobs cancelled while waiting in the queue
  while (queue.length > 0 && queue[0].cancelled) {
    const stale = queue.shift()!;
    settleJob(stale, null);
  }
  if (queue.length === 0) return;

  const w = ensureWorker();
  if (!w) {
    // Worker could not be spawned; drain remaining queued jobs via async inline fallback
    const remaining = queue.splice(0);
    for (const job of remaining) {
      scheduleInlineFallback(job);
    }
    return;
  }

  const job = queue.shift()!;
  const id = ++seq;
  const timer = setTimeout(() => {
    stopWorker();
    finishRunning(id, null);
  }, TET_FEM_TIMEOUT_MS);

  running = { id, job, timer };
  const req: TetFemRequest = {
    type: 'SOLVE',
    id,
    cacheKey: job.cacheKey,
    node: job.node,
    material: job.material,
    options: job.options,
  };

  try {
    // Do NOT transfer caller-owned SceneNode buffers; worker transfers output buffers back.
    w.postMessage(req);
  } catch {
    stopWorker();
    finishRunning(id, null);
  }
}

function scheduleInlineFallback(job: PendingJob): void {
  void Promise.resolve().then(() => {
    if (job.cancelled || job.settled) {
      settleJob(job, null);
      return;
    }
    try {
      const result = solve3DTetFemModes(job.node, job.material, {
        ...job.options,
        noCache: true,
      });
      if (job.cancelled) {
        settleJob(job, null);
        return;
      }
      if (result) {
        setCachedTetFemModes(job.cacheKey, result);
        settleJob(job, result);
        notifyUpgrade(job.cacheKey, result);
      } else {
        settleJob(job, null);
      }
    } catch {
      settleJob(job, null);
    }
  });
}

/**
 * Returns true when a real Web Worker (browser) or a test-injected worker factory
 * is available for off-main-thread 3D Tet-FEM execution.
 */
export function hasTetFemWorker(): boolean {
  if (customFactorySet) {
    return worker !== null || ensureWorker() !== null;
  }
  return typeof Worker !== 'undefined';
}

/** Number of 3D Tet-FEM jobs currently running or waiting in the queue. */
export function tetFemJobsPending(): number {
  return inFlightByKey.size;
}

/** Subscribe to cache upgrades whenever an off-thread Tet-FEM solve completes. */
export function onTetFemCacheUpgrade(listener: UpgradeListener): () => void {
  upgradeListeners.add(listener);
  return () => {
    upgradeListeners.delete(listener);
  };
}

/**
 * Cancels a specific queued or in-flight Tet-FEM request by its `cacheKey`.
 * Returns true if an active request was cancelled.
 */
export function cancelTetFemRequest(cacheKey: string): boolean {
  const job = inFlightByKey.get(cacheKey);
  if (!job) return false;
  job.cancelled = true;
  const qIdx = queue.indexOf(job);
  if (qIdx !== -1) {
    queue.splice(qIdx, 1);
  }
  settleJob(job, null);
  return true;
}

/**
 * Cancels all queued or in-flight Tet-FEM requests belonging to `nodeId`
 * (optionally preserving `keepCacheKey`). Returns the count of cancelled jobs.
 */
export function cancelTetFemRequestsForNode(nodeId: string, keepCacheKey?: string): number {
  let cancelledCount = 0;
  for (const [key, job] of Array.from(inFlightByKey.entries())) {
    if (job.nodeId === nodeId && key !== keepCacheKey) {
      if (cancelTetFemRequest(key)) cancelledCount++;
    }
  }
  return cancelledCount;
}

/**
 * Requests a 3D Tet-FEM modal solve off the main thread.
 *
 * - Returns cached results immediately when present.
 * - Deduplicates concurrent calls with identical `(geometry, material, options)` hash.
 * - Automatically cancels stale queued/in-flight solves for the same `node.id` when
 *   geometry or material has changed.
 * - Falls back gracefully to an async inline solve in non-Worker / Node environments.
 */
export function requestTetFemModesOffThread(
  node: SceneNode,
  material: TetFemMaterialSpec,
  opts: TetFemModalOptions = {},
): Promise<TetFemModalResult | null> {
  const cacheKey = computeTetFemCacheKey(node, material, opts);

  if (!opts.noCache) {
    const cached = getCachedTetFemModes(cacheKey);
    if (cached) return Promise.resolve(cached);
  }

  const existing = inFlightByKey.get(cacheKey);
  if (existing && !existing.cancelled) {
    return existing.promise;
  }

  // Cancel any stale pending solves for the same body before enqueuing the new revision
  cancelTetFemRequestsForNode(node.id, cacheKey);

  let resolveJob!: (value: TetFemModalResult | null) => void;
  const promise = new Promise<TetFemModalResult | null>((resolve) => {
    resolveJob = resolve;
  });

  const job: PendingJob = {
    cacheKey,
    nodeId: node.id,
    node,
    material,
    options: opts,
    cancelled: false,
    settled: false,
    promise,
    resolve: resolveJob,
  };

  inFlightByKey.set(cacheKey, job);

  if (hasTetFemWorker()) {
    queue.push(job);
    pump();
  } else {
    scheduleInlineFallback(job);
  }

  return promise;
}

/**
 * Resolves once all currently queued/running off-thread 3D Tet-FEM jobs finish,
 * bounded by `timeoutMs` so callers (such as play-start gating) never stall indefinitely.
 */
export async function waitForPendingTetFemJobs(timeoutMs = 8000): Promise<void> {
  if (inFlightByKey.size === 0) return;
  const deadline = Date.now() + Math.max(100, timeoutMs);
  while (inFlightByKey.size > 0) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const pending = Array.from(inFlightByKey.values()).map((j) => j.promise);
    await Promise.race([
      Promise.allSettled(pending),
      new Promise<void>((resolve) => setTimeout(resolve, remaining)),
    ]);
  }
}

/**
 * For tests: injects a custom worker factory (or `null` to restore the default).
 * Resets any active worker, queue, and pending requests.
 */
export function setTetFemWorkerFactory(factory: (() => TetFemWorkerLike | null) | null): void {
  stopWorker();
  if (running) {
    clearTimeout(running.timer);
    running.job.cancelled = true;
    settleJob(running.job, null);
    running = null;
  }
  for (const job of queue.splice(0)) {
    job.cancelled = true;
    settleJob(job, null);
  }
  for (const job of Array.from(inFlightByKey.values())) {
    job.cancelled = true;
    settleJob(job, null);
  }
  inFlightByKey.clear();
  customFactorySet = factory !== null;
  spawn = factory ?? defaultSpawn;
}

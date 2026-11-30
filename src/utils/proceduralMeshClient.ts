// ---------------------------------------------------------------------------
// Client for the sandboxed procedural mesh Web Worker.
// Enforces a strict execution timeout (default 10 s, max 30 s) and terminates
// the worker on timeout so infinite loops never wedge the browser tab.
// Falls back to inline execution in Node/Vitest when Worker is unavailable.
// ---------------------------------------------------------------------------

import { runProceduralMeshScriptInline, type MeshScriptRunResult } from './proceduralMeshRunner';
import type { ProceduralWorkerRequest, ProceduralWorkerResponse } from '../workers/proceduralMeshWorker';

export const DEFAULT_MESH_SCRIPT_TIMEOUT_MS = 10_000;
export const MAX_MESH_SCRIPT_TIMEOUT_MS = 30_000;

export interface ProceduralWorkerLike {
  onmessage: ((evt: MessageEvent<ProceduralWorkerResponse>) => void) | null;
  onerror: ((evt: ErrorEvent | unknown) => void) | null;
  postMessage: (msg: ProceduralWorkerRequest) => void;
  terminate: () => void;
}

let workerFactory: (() => ProceduralWorkerLike) | null = null;
let nextJobId = 1;

/** Test seam: inject a mock worker factory (pass null to restore browser Worker). */
export function setProceduralWorkerFactory(factory: (() => ProceduralWorkerLike) | null): void {
  workerFactory = factory;
}

function createWorker(): ProceduralWorkerLike | null {
  if (workerFactory) return workerFactory();
  if (typeof Worker === 'undefined') return null;
  return new Worker(
    new URL('../workers/proceduralMeshWorker.ts', import.meta.url),
    { type: 'module' },
  ) as unknown as ProceduralWorkerLike;
}

/**
 * Execute a procedural mesh JS script inside an isolated Web Worker with a
 * strict timeout. On timeout, `worker.terminate()` is called immediately.
 */
export async function runProceduralMeshScript(
  code: string,
  options: { timeoutMs?: number } = {},
): Promise<MeshScriptRunResult> {
  const timeoutMs = Math.min(
    MAX_MESH_SCRIPT_TIMEOUT_MS,
    Math.max(50, Math.round(options.timeoutMs ?? DEFAULT_MESH_SCRIPT_TIMEOUT_MS)),
  );

  const worker = createWorker();
  if (!worker) {
    // Node/Vitest fallback when Worker is not available
    return runProceduralMeshScriptInline(code);
  }

  const jobId = nextJobId++;

  return new Promise<MeshScriptRunResult>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      worker.onmessage = null;
      worker.onerror = null;
      try {
        worker.terminate();
      } catch {
        // ignore termination errors
      }
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`Mesh script timed out after ${timeoutMs} ms and was terminated.`));
    }, timeoutMs);

    worker.onmessage = (evt: MessageEvent<ProceduralWorkerResponse>) => {
      if (settled || evt.data?.id !== jobId) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      if (evt.data.ok) {
        resolve(evt.data.result);
      } else {
        reject(new Error(evt.data.error));
      }
    };

    worker.onerror = (evt: ErrorEvent | unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      const message =
        evt && typeof evt === 'object' && 'message' in evt && typeof (evt as ErrorEvent).message === 'string'
          ? (evt as ErrorEvent).message
          : 'Mesh script worker crashed unexpectedly.';
      reject(new Error(message));
    };

    try {
      worker.postMessage({ id: jobId, code });
    } catch (err) {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        cleanup();
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    }
  });
}

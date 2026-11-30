// ---------------------------------------------------------------------------
// Sandboxed Web Worker for `physics_run_mesh_script`.
// Runs procedural JS snippets off the main thread so infinite loops can be
// terminated cleanly via `worker.terminate()`.
// ---------------------------------------------------------------------------

import { runProceduralMeshScriptInline, type MeshScriptRunResult } from '../utils/proceduralMeshRunner';

export interface ProceduralWorkerRequest {
  id: number;
  code: string;
}

export type ProceduralWorkerResponse =
  | { id: number; ok: true; result: MeshScriptRunResult }
  | { id: number; ok: false; error: string };

const postReply = self.postMessage.bind(self);

// Harden the worker global scope before executing any user/copilot script so
// prototype-chain escapes (e.g. `({}).constructor.constructor('return self')()`)
// cannot perform same-origin network, storage, or message-spoofing operations.
const STRIPPED_WORKER_GLOBALS = [
  'fetch',
  'XMLHttpRequest',
  'WebSocket',
  'EventSource',
  'importScripts',
  'indexedDB',
  'caches',
  'BroadcastChannel',
  'Worker',
  'SharedWorker',
  'postMessage',
];
for (const key of STRIPPED_WORKER_GLOBALS) {
  try {
    Object.defineProperty(globalThis, key, {
      value: undefined,
      writable: false,
      configurable: false,
    });
  } catch {
    try {
      (globalThis as Record<string, unknown>)[key] = undefined;
    } catch {
      // ignore non-writable globals
    }
  }
}

self.onmessage = (evt: MessageEvent<ProceduralWorkerRequest>) => {
  const { id, code } = evt.data;
  try {
    const result = runProceduralMeshScriptInline(code);
    const reply: ProceduralWorkerResponse = { id, ok: true, result };
    postReply(reply);
  } catch (err) {
    const reply: ProceduralWorkerResponse = {
      id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
    postReply(reply);
  }
};

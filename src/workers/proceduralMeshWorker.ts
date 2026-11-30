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

self.onmessage = (evt: MessageEvent<ProceduralWorkerRequest>) => {
  const { id, code } = evt.data;
  try {
    const result = runProceduralMeshScriptInline(code);
    const reply: ProceduralWorkerResponse = { id, ok: true, result };
    self.postMessage(reply);
  } catch (err) {
    const reply: ProceduralWorkerResponse = {
      id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
    self.postMessage(reply);
  }
};

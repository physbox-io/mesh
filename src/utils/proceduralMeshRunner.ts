// ---------------------------------------------------------------------------
// Sandboxed runner for procedural JS mesh scripts.
// Pure TS, zero store/DOM dependencies — runs in proceduralMeshWorker (browser)
// and directly in Node/Vitest fallback.
// ---------------------------------------------------------------------------

import {
  clamp,
  colorVertices,
  ensureOutwardWinding,
  extrudePolygon,
  extrudeRing,
  finalizeProceduralMesh,
  loftSpline,
  mergeMeshes,
  mix,
  revolveProfile,
  sdBox,
  sdCapsule,
  sdCone,
  sdCylinder,
  sdEllipsoid,
  sdfToMesh,
  sdSphere,
  sdTaperedCapsule,
  sdTorus,
  smax,
  smin,
  smoothstep,
  ssub,
  taubinSmooth,
  transformMesh,
  type FinalizedProceduralMesh,
  type ProceduralMesh,
} from './proceduralMeshLib';

export interface MeshScriptRunResult extends FinalizedProceduralMesh {
  warnings: string[];
  elapsedMs: number;
}

const SANDBOX_API = {
  // Builders
  sdfToMesh,
  loftSpline,
  revolveProfile,
  extrudePolygon,
  extrudeRing,
  // Mesh ops
  taubinSmooth,
  mergeMeshes,
  transformMesh,
  colorVertices,
  ensureOutwardWinding,
  // SDF math & primitives
  smin,
  smax,
  ssub,
  clamp,
  mix,
  smoothstep,
  sdSphere,
  sdBox,
  sdCapsule,
  sdTaperedCapsule,
  sdEllipsoid,
  sdTorus,
  sdCone,
  sdCylinder,
  // Convenience constants
  PI: Math.PI,
};

const BLOCKED_GLOBALS = [
  'self',
  'globalThis',
  'window',
  'document',
  'fetch',
  'XMLHttpRequest',
  'WebSocket',
  'EventSource',
  'importScripts',
  'navigator',
  'location',
  'indexedDB',
  'caches',
  'localStorage',
  'sessionStorage',
  'postMessage',
  'close',
  'Worker',
  'SharedWorker',
  'Function',
];

const API_KEYS = Object.keys(SANDBOX_API);
const API_VALS = API_KEYS.map((k) => (SANDBOX_API as Record<string, unknown>)[k]);

/**
 * Execute a procedural mesh JS snippet inside a restricted scope exposing ONLY
 * `Math` + the `proceduralMeshLib` helpers. The script must return a
 * `{ positions, faces, colors? }` mesh (e.g. from `sdfToMesh`, `loftSpline`,
 * `extrudePolygon`, `mergeMeshes`, `colorVertices`, etc.).
 */
export function runProceduralMeshScriptInline(code: string): MeshScriptRunResult {
  if (typeof code !== 'string' || !code.trim()) {
    throw new Error('Mesh script code must be a non-empty string.');
  }
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const warnings: string[] = [];

  const paramNames = [...API_KEYS, ...BLOCKED_GLOBALS];
  const body = `"use strict";\n${code}`;

  let fn: (...args: unknown[]) => unknown;
  try {
    fn = new Function(...paramNames, body) as (...args: unknown[]) => unknown;
  } catch (err) {
    throw new Error(`Mesh script syntax error: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }

  let rawResult: unknown;
  try {
    const blockedArgs = new Array(BLOCKED_GLOBALS.length).fill(undefined);
    rawResult = fn(...API_VALS, ...blockedArgs);
  } catch (err) {
    throw new Error(`Mesh script runtime error: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }

  if (
    !rawResult ||
    typeof rawResult !== 'object' ||
    !Array.isArray((rawResult as ProceduralMesh).positions) ||
    !Array.isArray((rawResult as ProceduralMesh).faces)
  ) {
    throw new Error(
      'Mesh script must return a mesh object { positions: number[], faces: number[], colors?: Uint8Array } ' +
      '(for example: `return sdfToMesh(...)`, `return loftSpline(...)`, or `return colorVertices(mesh, ...)`).',
    );
  }

  const mesh = rawResult as ProceduralMesh;
  const finalized = finalizeProceduralMesh(mesh);
  if (!finalized.stats.watertight) {
    warnings.push('Generated mesh is not watertight (has open boundary or non-manifold edges).');
  }
  if (finalized.stats.signedVolumeMm3 <= 0) {
    warnings.push('Generated mesh has zero or non-positive volume.');
  }

  const elapsedMs = Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0);
  return {
    ...finalized,
    warnings,
    elapsedMs,
  };
}

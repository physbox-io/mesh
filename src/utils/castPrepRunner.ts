/**
 * Runs "Prepare for casting" against the live store: the async half of
 * castPrep.ts. Finding a body's edges and compiling its roundings both go
 * through the OpenSCAD worker pool, so this cannot be one store action — it is
 * a short sequence of them, of which only the first takes an undo snapshot, so
 * the whole thing undoes in one step.
 *
 *   1. Switch any prep already on off, so a change of settings never stacks.
 *   2. beginCastPrep: snapshot every body's shape onto sceneGraph.castPrep.
 *   3. Edges: find each body's edges, plan the breaks, write them, compile.
 *      A body whose roundings will not compile goes back as it was.
 *   4. Draft (sand only): bake the taper into every body.
 *   5. finishCastPrep: fingerprint each body as prep left it.
 */
import * as THREE from 'three';
import { useStore } from '../store/useStore';
import { compileCsgNodes } from '../hooks/useCsgCompile';
import { generateCastPattern } from './castPatternExporter';
import { resolveCsgGeoms } from './csg';
import { bodyEdges, bodyUp, whyNotRoundable } from './edgeRoundBase';
import { analyzeMesh, weldByPosition } from './meshIntegrity';
import { nodeWorldMatrix } from './combineBodies';
import {
  bodySolids,
  eachBody,
  edgeOnPlane,
  planEdgeRounds,
  shapeSignature,
  snapshotShape,
  whyNotPrepped,
} from './castPrep';
import type { CastPrep, EdgeRoundFeature, SceneGraph, SceneNode } from '../types/scene';

export interface CastPrepOptions {
  /** Sand draws the pattern, so it gets draft and keeps its parting face sharp; lost PLA gets edges only. */
  method: 'sand' | 'lost-pla';
  /** Degrees; ignored for lost PLA. 0 for no draft. */
  draftDeg: number;
  draftMode: 'add' | 'remove' | 'centre';
  /** Break the edges at all. */
  edges: boolean;
  /** Outside chamfer in mm (the inside fillet is half again), or 'auto' to size from each part. */
  edgeSizeMm: number | 'auto';
  /** The parting plane, as the Mold dialog's Sand and Lost PLA tabs take it: mm above the part's base, or 'auto'. */
  partingFromBaseMm: number | 'auto';
  /** Optional body IDs (and their descendants) to restrict prep to; omitted = all bodies in the scene. */
  bodyIds?: string[];
}

export interface CastPrepReport {
  ok: boolean;
  error?: string;
  /** Bodies prep treated. One whose edges would not break is still drafted, and still counts. */
  treated: number;
  draftDeg: number;
  /** Largest breaks used, mm; null when edges were off. */
  edges: { chamferMm: number; filletMm: number } | null;
  sharpEdges: number;
  /** A point on each of the first few edges left sharp, world mm. */
  sharpEdgesAtMm?: [number, number, number][];
  skipped: { name: string; reason: string }[];
  /** Bodies left unprepared, in words. */
  warnings?: string[];
}

function findNode(nodes: SceneNode[], id: string): SceneNode | null {
  for (const n of nodes || []) {
    if (n.id === id) return n;
    const hit = findNode(n.children || [], id);
    if (hit) return hit;
  }
  return null;
}

function stripTextures(nodes: SceneNode[]): SceneNode[] {
  return (nodes || []).map((n) => ({
    ...n,
    geoms: n.geoms?.map((g) => (g.textures?.length ? { ...g, textures: undefined } : g)),
    children: n.children?.length ? stripTextures(n.children) : n.children,
  }));
}

/** The parting plane the Mold dialog's pattern tabs would use, as a world height in metres. */
export function findPartingZ(scene: SceneGraph, partingFromBaseMm: number | 'auto'): number {
  // The pattern without its gating or surface textures is all that is needed to choose a plane.
  const r = generateCastPattern(
    { ...scene, nodes: stripTextures(scene.nodes), castPrep: undefined },
    { method: 'sand', addGating: false, partingFromBaseMm },
  );
  return r.summary.partingWorldZ;
}

async function findPartingZAsync(scene: SceneGraph, partingFromBaseMm: number | 'auto'): Promise<number> {
  if (typeof Worker === 'undefined') return findPartingZ(scene, partingFromBaseMm);
  const { ExportWorkerClient } = await import('./exportWorkerClient');
  const client = new ExportWorkerClient();
  try {
    const r = await client.run(
      'cast',
      { ...scene, nodes: stripTextures(scene.nodes), castPrep: undefined },
      { method: 'sand', addGating: false, partingFromBaseMm },
    );
    return r.summary.partingWorldZ;
  } finally {
    client.dispose();
  }
}

const round2 = (m: number) => Math.round(m * 1e5) / 100;

/**
 * Checks whether all rendered mesh geoms of a body are watertight.
 * Returns null when watertight (or when the body has only analytical primitives),
 * otherwise a short diagnostic string describing the integrity failure.
 */
export function meshWatertightIssue(node: SceneNode | null | undefined): string | null {
  if (!node) return null;
  for (const g of resolveCsgGeoms(node, 'render')) {
    if (g.role === 'collision' || (g.role === 'visual' && !g.csgDerived)) continue;
    const faces = g.faces;
    const pos = g.renderVertices || g.vertices;
    if (!faces?.length || !pos?.length) continue;
    const welded = weldByPosition(pos, faces);
    const m = analyzeMesh(welded.positions, welded.faces);
    if (m && !m.closed) {
      const parts: string[] = [];
      if (m.nonManifoldEdges) parts.push(`${m.nonManifoldEdges} non-manifold edges`);
      if (m.boundaryEdges) parts.push(`${m.boundaryEdges} boundary edges`);
      if (m.degenerateTriangles) parts.push(`${m.degenerateTriangles} degenerate triangles`);
      return parts.join(', ') || 'mesh not closed';
    }
  }
  return null;
}

/**
 * Drops newly-added circular rim edges from a planned feature list while keeping
 * pre-existing roundings untouched. Returns the filtered list and how many
 * circular rims were dropped.
 */
export function stripAddedCircleEdges(
  planned: EdgeRoundFeature[],
  existingCount: number,
): { features: EdgeRoundFeature[]; dropped: number } {
  const kept: EdgeRoundFeature[] = planned.slice(0, existingCount);
  let dropped = 0;
  for (let i = existingCount; i < planned.length; i++) {
    const f = planned[i];
    const edges = f.edges.filter((e) => e.kind !== 'circle');
    dropped += f.edges.length - edges.length;
    if (edges.length > 0) kept.push(edges.length === f.edges.length ? f : { ...f, edges });
  }
  return { features: kept, dropped };
}

export async function runCastPrep(opts: CastPrepOptions): Promise<CastPrepReport> {
  const store = () => useStore.getState();
  if (store().castPrepBusy) return { ok: false, error: 'Prepare for casting is already running.', treated: 0, draftDeg: 0, edges: null, sharpEdges: 0, skipped: [] };

  const sand = opts.method === 'sand';
  const draftDeg = sand ? Math.max(0, Math.min(15, opts.draftDeg)) : 0;
  store().setCastPrepBusy('Starting…');
  try {
    if (store().sceneGraph.castPrep) store().clearCastPrep();

    // --- Which bodies, and their originals -------------------------------
    const scene = store().sceneGraph;
    const allowedIds = opts.bodyIds?.length ? new Set(opts.bodyIds) : null;
    const originals: CastPrep['originals'] = {};
    const skipped: CastPrep['skipped'] = [];
    for (const { node, world } of eachBody(scene)) {
      if (allowedIds && !allowedIds.has(node.id)) continue;
      const why = whyNotPrepped(node, world);
      if (why) {
        // A body with nothing solid (the ground) is not worth a line in the report.
        if (bodySolids(node, world).length > 0) skipped.push({ nodeId: node.id, name: node.name, reason: why });
        continue;
      }
      originals[node.id] = { shape: snapshotShape(node), signature: shapeSignature(node) };
    }
    const ids = Object.keys(originals);
    if (ids.length === 0) {
      return { ok: false, error: 'There is no solid part in the scene to prepare.', treated: 0, draftDeg: 0, edges: null, sharpEdges: 0, skipped: skipped.map(({ name, reason }) => ({ name, reason })) };
    }

    const partingScene = allowedIds
      ? {
          ...scene,
          nodes: (function filterNodes(nodes: SceneNode[]): SceneNode[] {
            const out: SceneNode[] = [];
            for (const n of nodes) {
              const kids = n.children?.length ? filterNodes(n.children) : [];
              if (allowedIds.has(n.id) || kids.length > 0) {
                out.push(allowedIds.has(n.id) ? n : { ...n, geoms: [], children: kids });
              }
            }
            return out;
          })(scene.nodes),
        }
      : scene;
    const partingZ = sand ? await findPartingZAsync(partingScene, opts.partingFromBaseMm) : 0;
    store().beginCastPrep({ draftDeg: 0, draftMode: opts.draftMode, partingZ, edges: null, originals, skipped, sharpEdges: 0 });

    // --- Edges -----------------------------------------------------------
    let sharpEdges = 0, chamfer = 0, fillet = 0;
    /** Where the first few sharp edges are, world mm. */
    const sharpAtMm: [number, number, number][] = [];
    if (opts.edges) {
      const features: Record<string, EdgeRoundFeature[]> = {};
      const existingCounts: Record<string, number> = {};
      const wasWatertight = new Map<string, boolean>();
      const failed: { id: string; reason: string }[] = [];
      const roundable = ids.filter((id) => whyNotRoundable(findNode(store().sceneGraph.nodes, id)) === null);
      for (let i = 0; i < roundable.length; i++) {
        const id = roundable[i];
        const nodes = store().sceneGraph.nodes;
        const node = findNode(nodes, id);
        if (!node) continue;
        wasWatertight.set(id, meshWatertightIssue(node) === null);
        store().setCastPrepBusy(`Finding edges · ${i + 1}/${roundable.length}`);
        try {
          const found = await bodyEdges(node, bodyUp(nodes, id));
          const world = nodeWorldMatrix(nodes, id);
          const existing = node.edgeRounds ?? [];
          const plan = planEdgeRounds(
            found.edges,
            found.smallestDimension,
            opts.edgeSizeMm,
            existing,
            // The parting face is rammed flat on the board: a break there would
            // leave sand overhanging it.
            sand && world ? (e) => e.edge.convex && edgeOnPlane(e, world, partingZ) : undefined,
          );
          sharpEdges += plan.sharp;
          if (world) {
            for (const p of plan.sharpAt) {
              if (sharpAtMm.length >= 5) break;
              const v = new THREE.Vector3(p[0], p[1], p[2]).applyMatrix4(world);
              sharpAtMm.push([Math.round(v.x * 1000), Math.round(v.y * 1000), Math.round(v.z * 1000)]);
            }
          }
          chamfer = Math.max(chamfer, plan.chamfer);
          fillet = Math.max(fillet, plan.fillet);
          if (plan.broken > 0) {
            features[id] = plan.features;
            existingCounts[id] = existing.length;
          }
        } catch (err) {
          failed.push({ id, reason: `Edges left sharp: ${err instanceof Error ? err.message : String(err)}` });
        }
      }

      if (Object.keys(features).length > 0) {
        store().setCastPrepBusy('Breaking edges…');
        store().writeCastPrepEdges(features);
        await compileCsgNodes(true);

        const retryWithoutCircles: Record<string, EdgeRoundFeature[]> = {};
        const retryDroppedCounts: Record<string, number> = {};
        for (const id of Object.keys(features)) {
          const node = findNode(store().sceneGraph.nodes, id);
          const err = node?.csgError;
          const wtErr = !err && wasWatertight.get(id) ? meshWatertightIssue(node) : null;
          if (!err && !wtErr) continue;

          const existingCount = existingCounts[id] ?? 0;
          const stripped = stripAddedCircleEdges(features[id], existingCount);
          if (stripped.dropped > 0 && stripped.features.length > existingCount) {
            retryWithoutCircles[id] = stripped.features;
            retryDroppedCounts[id] = stripped.dropped;
          } else {
            failed.push({ id, reason: `Edges left sharp: ${err ?? `rounding broke watertightness (${wtErr})`}` });
          }
        }

        if (Object.keys(retryWithoutCircles).length > 0) {
          store().setCastPrepBusy('Refining edge breaks…');
          store().writeCastPrepEdges(retryWithoutCircles);
          await compileCsgNodes(true);
          for (const id of Object.keys(retryWithoutCircles)) {
            const node = findNode(store().sceneGraph.nodes, id);
            const err = node?.csgError;
            const wtErr = !err && wasWatertight.get(id) ? meshWatertightIssue(node) : null;
            if (err || wtErr) {
              failed.push({ id, reason: `Edges left sharp: ${err ?? `rounding broke watertightness (${wtErr})`}` });
            } else {
              sharpEdges += retryDroppedCounts[id] ?? 0;
            }
          }
        }
      }
      store().revertCastPrepEdges(failed);
      if (failed.length > 0) await compileCsgNodes(true);
    }

    // --- Draft -----------------------------------------------------------
    if (draftDeg > 0) {
      store().setCastPrepBusy('Drafting walls…');
      store().bakeCastPrepDraft({ deg: draftDeg, mode: opts.draftMode, partingZ });
    }

    const edges = opts.edges ? { chamferMm: round2(chamfer), filletMm: round2(fillet) } : null;
    const prepBeforeFinish = store().sceneGraph.castPrep;
    const skippedIds = new Set((prepBeforeFinish?.skipped ?? []).map((s) => s.nodeId));
    const skippedAll = draftDeg === 0 && ids.length > 0 && ids.every((id) => skippedIds.has(id));
    if (skippedAll) {
      const skippedOut = (prepBeforeFinish?.skipped ?? []).map(({ name, reason }) => ({ name, reason }));
      store().clearCastPrep();
      await store().recompile(store().sceneGraph, undefined, false, true);
      return {
        ok: true,
        treated: 0,
        draftDeg,
        edges: null,
        sharpEdges,
        ...(sharpAtMm.length ? { sharpEdgesAtMm: sharpAtMm } : {}),
        skipped: skippedOut,
        warnings: skippedOut.map(({ name, reason }) => `${name} was not prepared: ${reason}`),
      };
    }
    store().finishCastPrep({ edges, sharpEdges });
    await store().recompile(store().sceneGraph, undefined, false, true);

    const prep = store().sceneGraph.castPrep;
    const skippedOut = (prep?.skipped ?? []).map(({ name, reason }) => ({ name, reason }));
    return {
      ok: true,
      treated: ids.length,
      draftDeg,
      edges,
      sharpEdges,
      ...(sharpAtMm.length ? { sharpEdgesAtMm: sharpAtMm } : {}),
      skipped: skippedOut,
      // A body left as it was is a part the pattern takes unprepared.
      warnings: skippedOut.map(({ name, reason }) => `${name} was not prepared: ${reason}`),
    };
  } catch (err) {
    // Half a prep is worse than none: take whatever landed back off.
    if (store().sceneGraph.castPrep) store().clearCastPrep();
    return { ok: false, error: err instanceof Error ? err.message : String(err), treated: 0, draftDeg: 0, edges: null, sharpEdges: 0, skipped: [] };
  } finally {
    store().setCastPrepBusy(null);
  }
}

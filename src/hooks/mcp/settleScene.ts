// ---------------------------------------------------------------------------
// Putting a scene an agent built into the store, and waiting for it to settle
// ---------------------------------------------------------------------------

import { clothNamesIn, clothWarningsFor } from '../../store/clothStatus';
import { useStore } from '../../store/useStore';
import { clearBreakage } from '../../store/breakage';
import { compileBodyScad } from '../../utils/openscad';
import { compileCsgNodes, pendingColliderBodies } from '../useCsgCompile';
import type { SceneGraph, SceneNode } from '../../types/scene';
import { type PhysicsWindow, countBodies } from './bridgeUtils';
import { clearPendingDeclarativeOps, pendingDeclarativeOps, type PendingDeclarativeOps } from './bodyDefaults';
import { applyDeclarativePreCsgFeatures, applyDeclarativePostCsgFeatures } from './bodyFeatures';
import { unresolvedReferences, unresolvedReferenceWarnings } from '../../utils/unresolvedReferences';
import { couplingWarnings } from '../../utils/sceneCouplings';
import { sceneHasMovableBodies } from '../../utils/convexDecomposition';
import { bodyPhysicsKey } from '../../utils/sceneSummary';

/**
 * How long a scene build waits for its convex pieces before answering: long
 * enough for a cup, not for a chute. Pieces run one body at a time, a
 * two-turn chute is ~20 s on its own and a four-body marble run ~40 s, and
 * the hub drops a command at 60 s — reporting an error for a scene that was
 * built, which an agent then builds again. So the build answers and says
 * which bodies are still pending.
 */
const SETTLE_WAIT_FOR_COLLIDERS_MS = 3_000;

function indexNodesById(nodes: readonly SceneNode[] | undefined, into = new Map<string, SceneNode>()): Map<string, SceneNode> {
  for (const n of nodes || []) {
    into.set(n.id, n);
    indexNodesById(n.children, into);
  }
  return into;
}

function hasForcedDecompose(nodes: readonly SceneNode[] | undefined): boolean {
  for (const n of nodes || []) {
    if (n.collision === 'decompose') return true;
    if (n.children?.length && hasForcedDecompose(n.children)) return true;
  }
  return false;
}

function nodeCollisionOrGeometryChanged(prev: SceneNode, next: SceneNode): boolean {
  if (prev === next) return false;
  if (bodyPhysicsKey(prev) !== bodyPhysicsKey(next)) return true;
  if (
    prev.collision !== next.collision ||
    prev.collisionResolution !== next.collisionResolution ||
    prev.collisionHulls !== next.collisionHulls ||
    prev.scad !== next.scad ||
    prev.csgEnabled !== next.csgEnabled ||
    prev.csgSectors !== next.csgSectors ||
    prev.brickwork !== next.brickwork
  ) {
    return true;
  }
  const prevGeoms = prev.geoms || [];
  const nextGeoms = next.geoms || [];
  if (prevGeoms.length !== nextGeoms.length) return true;
  for (let i = 0; i < nextGeoms.length; i++) {
    if ((prevGeoms[i].dynamic ?? null) !== (nextGeoms[i].dynamic ?? null)) return true;
  }
  return false;
}

/**
 * Whether `settleScene` should block waiting on convex decomposition.
 *
 * Skips blocking when:
 * - the caller explicitly opted out (`waitForColliders === false`),
 * - the scene is static-only (`dynamic: false`, no joints/cloth/composite/sim)
 *   and no body explicitly requests `collision: 'decompose'`, or
 * - this is an in-place edit (not a `freshStart`) where no body's geometry,
 *   pose, joints, or collision settings changed (e.g., material-only edits to
 *   `deformMaterial`, `roughness`, `metalness`, or `rgba`).
 */
export function shouldWaitForColliders(
  prevNodes: readonly SceneNode[] | undefined,
  nextNodes: readonly SceneNode[],
  opts: { waitForColliders: boolean; freshStart?: boolean; hasPendingOps?: boolean },
): boolean {
  if (!opts.waitForColliders) return false;
  if (!sceneHasMovableBodies(nextNodes) && !hasForcedDecompose(nextNodes)) return false;
  if (!opts.freshStart && !opts.hasPendingOps && prevNodes && prevNodes.length > 0) {
    const prevById = indexNodesById(prevNodes);
    const nextById = indexNodesById(nextNodes);
    let anyChanged = false;
    for (const [id, next] of nextById) {
      const prev = prevById.get(id);
      if (!prev || nodeCollisionOrGeometryChanged(prev, next)) {
        anyChanged = true;
        break;
      }
    }
    if (!anyChanged) return false;
  }
  return true;
}

/** A body whose OpenSCAD source did not compile, and what OpenSCAD said. */
export interface ScadFailure { id: string; name: string; error: string }

/** The line a reply carries for bodies whose SCAD did not compile. */
export const scadFailureError = (failures: ScadFailure[]) =>
  `SCAD did not compile for ${failures.map((f) => `'${f.name}' (${f.error})`).join('; ')}. Those bodies have no geometry; fix the source and send it again.`;

const hasCompiledScadMesh = (node: SceneNode): boolean =>
  (node.geoms || []).some(
    (g) => g.type === 'mesh' && !g.csgDerived && Array.isArray(g.vertices) && g.vertices.length > 0 && Array.isArray(g.faces) && g.faces.length > 0,
  );

/** Compiles every body's SCAD; answers with the bodies that did not compile. */
export const autoCompileScad = async (
  nodes: SceneNode[],
  opts: { skipCompiled?: boolean } = {},
): Promise<ScadFailure[]> => {
  const failures: ScadFailure[] = [];
  const scadNodes: SceneNode[] = [];
  const collect = (nodesList: SceneNode[]) => {
    if (!nodesList) return;
    for (const node of nodesList) {
      if (node.scad && !(opts.skipCompiled && hasCompiledScadMesh(node))) scadNodes.push(node);
      collect(node.children || []);
    }
  };
  collect(nodes);

  // These used to be compiled strictly sequentially: openscad-wasm has shared
  // global state, and running two compiles concurrently was observed to silently
  // return an empty mesh for one of them. That constraint is per-realm, and
  // compileSCAD now dispatches across a pool of workers that each get their own
  // realm - so firing them together is safe, and a scene with several scad nodes
  // compiles in parallel instead of paying the sum of every node's compile time.
  // (Within any one worker compiles are still serialized; excess nodes queue.)
  await Promise.all(scadNodes.map(async (node) => {
    // openscad-wasm has been observed to intermittently fail (throw, or return
    // empty output) on a compile immediately following another one, even when
    // run strictly sequentially with a fresh instance each time - some global
    // state in the library isn't fully torn down between calls. Retry a couple
    // of times before giving up, since a clean retry reliably succeeds.
    let compiled: { vertices: number[]; faces: number[]; renderVertices: number[] } | null = null;
    let lastErr: unknown = null;
    for (let attempt = 0; attempt < 3 && !compiled; attempt++) {
      if (attempt > 0) await new Promise(r => setTimeout(r, 100));
      try {
        // `collect` only ever pushes a node that has one.
        const result = await compileBodyScad(node.scad!, node.scadUnits);
        // A technically-valid but empty STL (zero triangles) doesn't throw in
        // compileSCAD but is just as much a failed compile - retry it too.
        if (result.faces.length === 0) {
          lastErr = new Error('Compile produced an empty mesh (0 faces)');
          continue;
        }
        compiled = result;
      } catch (err) {
        lastErr = err;
      }
    }
    if (compiled) {
      // skipRecompile: the caller (settleScene) runs a single recompile after
      // every node is done. Without this, each node's own recompile fires an
      // unawaited MJCF/WASM build using whatever the scene looked like at that
      // moment - e.g. compiled while a later node's mesh doesn't exist yet - and
      // these overlapping builds race. Letting one of the stale/erroring ones
      // finish last silently corrupts lastCompileError even when the scene is fine.
      useStore.getState().updateNodeScad(node.id, node.scad!, compiled, true);
    } else {
      // A broken source used to go only to the console: the build said ok
      // and the body sat there with no mesh and a fallback mass.
      console.error(`Failed to auto-compile SCAD for node ${node.id} after 3 attempts:`, lastErr);
      failures.push({ id: node.id, name: node.name || node.id, error: lastErr instanceof Error ? lastErr.message : String(lastErr) });
    }
  }));
  return failures;
};

// Loads a scene and waits for it to fully settle before responding: SCAD bodies
// compile asynchronously, so a caller that gets an immediate ok:true has no way
// to know whether the scene it just loaded actually built successfully. This
// awaits the whole pipeline (all scad compiles, then a single final recompile)
// and reports the real MJCF compile result instead.
export const settleScene = async (
  nodes: SceneNode[],
  {
    replacesScene = true, freshStart = false, waitForColliders = true, sceneFields = {},
    opsMap = pendingDeclarativeOps,
  }: {
    replacesScene?: boolean; freshStart?: boolean;
    /** What a replacing scene says about itself (fidelity, pictures, environment...). */
    sceneFields?: Omit<SceneGraph, 'nodes'>;
    /** false: reply once the body is built; its convex pieces follow in the background. */
    waitForColliders?: boolean;
    /** Per-call declarative ops map so failed or concurrent calls never leak or collide. */
    opsMap?: Map<string, PendingDeclarativeOps>;
  } = {},
): Promise<{ ok: boolean; error?: string; nodeCount: number; topLevelCount: number; collisionPending?: string[]; note?: string; referenceWarnings?: string[]; couplingWarnings?: string[]; clothWarnings?: string[]; scadErrors?: ScadFailure[] }> => {
  const store = useStore.getState();
  const prevNodes = store.sceneGraph.nodes;
  const hasPendingOps = opsMap.size > 0;
  // Read before the store drops them: a typo in a target id did nothing, ok:true.
  const referenceWarnings = unresolvedReferenceWarnings(unresolvedReferences(nodes));
  // A freshly built/replaced scene (BUILD_SCENE/UPDATE_SCENE) is never a preset
  // load, so any note card left over from a previously-loaded preset (e.g.
  // "Double Pendulum") is now describing a scene that no longer exists. Clear
  // it here rather than relying on callers to remember to. Not for a caller
  // that only adds a body to the scene (CREATE_LATTICE, IMPORT_STL): that
  // wiped the user's own notes.
  if (replacesScene) {
    if (typeof window !== 'undefined') {
      (window as unknown as PhysicsWindow)._physics_setNoteCards?.([]);
    }
    // Clear stale runtime breakage (shattered bodies, broken welds, dents)
    // from the replaced scene so reused ids never inherit old wreckage.
    clearBreakage(useStore.setState);
  }
  // skipRecompile: this initial set uses placeholder (pre-scad) mesh geoms, so
  // an immediate recompile here would be both wasted work and another stale
  // build racing against the final one below.
  // A caller that only adds a body keeps what the scene says about itself:
  // print fidelity, cast prep, reference pictures, its name.
  store.updateScene(replacesScene ? { ...sceneFields, nodes } : { ...store.sceneGraph, ...sceneFields, nodes }, true);
  let scadErrors: ScadFailure[];
  try {
    scadErrors = await autoCompileScad(nodes, { skipCompiled: !replacesScene });
    await applyDeclarativePreCsgFeatures(nodes, opsMap);
    // Boolean bodies compile through the same OpenSCAD pool, and just as
    // asynchronously — a caller that got ok:true before they finished would be
    // told a scene built when its geometry didn't exist yet. skipFinalRecompile:
    // the single build below covers it. Convex pieces get a few seconds of
    // the command's 60 s, not all of it (see SETTLE_WAIT_FOR_COLLIDERS_MS).
    // Late ones land on their own; the reply and the summary say
    // collisionPending until they do. Static-only scenes and material-only
    // edits do not block waiting on convex decomposition.
    const currentNodes = useStore.getState().sceneGraph.nodes;
    const waitCollidersNow = shouldWaitForColliders(prevNodes, currentNodes, {
      waitForColliders,
      freshStart,
      hasPendingOps,
    });
    await compileCsgNodes(true, waitCollidersNow
      ? { colliderWaitMs: SETTLE_WAIT_FOR_COLLIDERS_MS }
      : { colliders: false });
    await applyDeclarativePostCsgFeatures(nodes, opsMap);
  } finally {
    clearPendingDeclarativeOps(nodes, opsMap);
  }
  // This is now the ONLY recompile triggered by this load, so there's nothing
  // left to race against. forceReset is false so recompile() preserves qpos/qvel
  // when the edit didn't change the DOF count (e.g. tweaking a color or adding a
  // fixed body) instead of always snapping the sim back to its initial state.
  // A new scene altogether (freshStart) starts its clock at zero instead of
  // carrying the old scene's time into its telemetry.
  await useStore.getState().recompile(useStore.getState().sceneGraph, undefined, freshStart, true);
  const compileError = useStore.getState().lastCompileError;
  const error = [compileError, scadErrors.length ? scadFailureError(scadErrors) : null].filter(Boolean).join(' ') || null;
  // nodeCount is every body, nested ones included: a ten-body ride built as
  // one tower with everything hung off it used to report nodeCount 1.
  const finalNodes = useStore.getState().sceneGraph.nodes;
  const pending = pendingColliderBodies();
  // A coupling the compiler had to leave out, said by name: it used to go
  // quietly, and the run reported every constraint held.
  const coupling = couplingWarnings(finalNodes);
  // A cloth that names a line it does not have, or could not be built, said here and not only in physics_get_state.
  const cloth = clothWarningsFor(clothNamesIn(nodes));
  return {
    ok: !error, ...(error ? { error } : {}), nodeCount: countBodies(finalNodes), topLevelCount: finalNodes.length,
    ...(scadErrors.length ? { scadErrors } : {}),
    ...(referenceWarnings.length ? { referenceWarnings } : {}),
    ...(coupling.length ? { couplingWarnings: coupling } : {}),
    ...(cloth.length ? { clothWarnings: cloth } : {}),
    ...(pending.length ? {
      collisionPending: pending,
      note: `Convex pieces for ${pending.join(', ')} are still being worked out, one body at a time — a few seconds each, up to ~20 s for a long coiled part. They collide as their convex hull until then. The scene is built: do not build it again. physics_run_headless waits for them; physics_get_scene_summary shows collisionPending until they land.`,
    } : {}),
  };
};

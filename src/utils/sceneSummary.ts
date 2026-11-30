/**
 * What physics_get_scene_summary says about a scene: each body by its pose,
 * joints and geoms, mesh geoms by their counts, bounds and integrity rather
 * than their arrays, how each body collides, and what the solver weighs it at.
 *
 * Kept out of the MCP bridge, and away from the store, so it can be tested on
 * a plain scene graph: everything it needs about the live app (the compiled
 * model, the graph that model was built from) is handed in.
 */
import type { SceneGeom, SceneGraph, SceneNode } from '../types/scene';
import type { ModelMirror } from '../types/sceneLayer';
import { analyzeMesh, meshShells, weldByPosition, MAX_CHECKED_TRIANGLES } from './meshIntegrity';
import { checkMeshInertia } from './meshInertiaCheck';
import { cageOriginInBodyMm } from './latticeFrame';
import { csgFrameOffset, csgHashOf, collisionModeOf, hasBooleanOps, meshChecksum } from './csg';
import { collidersAreStale, intrusionSentence, solidMeshGeoms, uncoveredSentence, SOLIDITY_DECOMPOSE_BELOW } from './convexDecomposition';
import { measurePart } from './solidMachiningExporter';
import { collidingGeomBoxes } from './collisionCheck';
import type { BodyWorldPos } from './bodyWorld';
import { clothFabricName } from './cloth/clothFabrics';
import { needsBodyFormBuild } from './cloth/bodyFormEdit';

export const bboxOf = (flatVerts: number[] | undefined) => {
  if (!flatVerts || flatVerts.length === 0) return undefined;
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < flatVerts.length; i += 3) {
    for (let a = 0; a < 3; a++) {
      const v = flatVerts[i + a];
      if (v < min[a]) min[a] = v;
      if (v > max[a]) max[a] = v;
    }
  }
  return { min, max };
};

/**
 * A mesh geom's bounds in the MuJoCo (Z-up) frame every other figure is in.
 * A collider carries only Y-up `vertices`, and measuring those reported its
 * box with Y and Z swapped beside the visual mesh's.
 */
/** A bounding box in millimetres. */
export const bboxMm = (b: { min: number[]; max: number[] } | null | undefined) => b && { min: mm(b.min)!, max: mm(b.max)! };

export const geomBboxOf = (g: SceneGeom) => {
  if (g.renderVertices?.length) return bboxOf(g.renderVertices);
  const b = bboxOf(g.vertices);
  // Y-up (x, y, z) is Z-up (x, -z, y).
  return b && { min: [b.min[0], -b.max[2], b.min[1]], max: [b.max[0], -b.min[2], b.max[1]] };
};

/**
 * Whether a mesh geom actually encloses anything.
 *
 * physics_get_lattice and physics_get_sculpt have always reported `watertight`,
 * and a raw mesh geom reported nothing at all — so a mesh assembled by hand out
 * of pieces could be full of open rims and inside-out triangles and every reply
 * would happily describe it by its vertex count and bounding box. That is a
 * scene which renders perfectly and exports as nothing, and it is not the kind
 * of thing anybody spots by looking.
 *
 * The three checks live in utils/meshIntegrity.ts, because the MJCF compiler
 * asks the same questions of the same mesh for a different reason — whether
 * MuJoCo can integrate its true volume for its mass — and the two must not
 * drift apart on what "closed" means.
 */
export function meshIntegrity(g: SceneGeom, opts?: { isSimulation?: boolean }): Record<string, unknown> {
  const faces = g.faces || [];
  const pos = g.renderVertices || g.vertices || [];
  const triangles = faces.length / 3;
  if (!triangles || !pos.length) return {};
  if (triangles > MAX_CHECKED_TRIANGLES) return { watertight: 'not checked — too many triangles' };
  // As a slicer reads it: vertices at the same point are one vertex.
  const welded = weldByPosition(pos, faces);
  const m = analyzeMesh(welded.positions, welded.faces);
  if (!m) return { watertight: 'not checked — too many triangles' };
  const counted = meshShells(welded.positions, welded.faces);
  // An inside-out mesh (windingInverted) has its pieces and hollows the other way round.
  const shells = counted && m.volume < 0 ? { ...counted, pieces: counted.voids, voids: counted.pieces } : counted;
  return {
    watertight: m.closed,
    // More than one piece is what a casting or a print needs to hear about:
    // a closed mesh can still be a part with its bolt heads floating loose.
    // Static simulation bodies are never cast or printed, so omit piecesNote for them.
    ...(shells && shells.pieces > 1
      ? {
          pieces: shells.pieces,
          ...(!opts?.isSimulation
            ? { piecesNote: `${shells.pieces} separate pieces in this mesh: anything not joined to the main body falls out of a casting or prints loose.` }
            : {}),
        }
      : {}),
    ...(shells && shells.voids ? { hollows: shells.voids } : {}),
    ...(m.boundaryEdges ? { boundaryEdges: m.boundaryEdges } : {}),
    ...(m.nonManifoldEdges ? { nonManifoldEdges: m.nonManifoldEdges } : {}),
    ...(m.degenerateTriangles ? { degenerateTriangles: m.degenerateTriangles } : {}),
    ...(m.closed && m.volume < 0 ? { windingInverted: true } : {}),
    // The case signed volume cannot see: some faces one way, some the other.
    ...(m.closed && !m.consistentlyWound ? { windingMixed: true } : {}),
    // Closed and wound outward, but folded through itself: its exact inertia
    // would not be positive, so mjcf.ts weighs it by its convex hull instead.
    ...(m.closed && m.consistentlyWound && !checkMeshInertia(pos, faces).ok
      ? { weighedByHull: true, note: 'The surface passes through itself, so this mesh is weighed by its convex hull, not its shape.' }
      : {}),
  };
}

/**
 * The bench stock against the design: the board every carve uses, and how the
 * scene's footprint and height compare with it, in plain numbers. Makers think
 * of their oak as stock, not as part of the design, and "the design is 5 mm
 * wider than your stock" is the sentence that saves the board.
 */
/** Sheet stock at or below this thickness (mm) is cut/unfolded flat rather than machined as a solid billet. */
const THIN_SHEET_MAX_MM = 3;

export function stockReport(scene: SceneGraph, stock: { widthMm: number; depthMm: number; thicknessMm: number }) {
  const design = scene.nodes?.length ? measurePart(scene, '+z', 100) : null;
  if (!design) return { ...stock };
  const r = (v: number) => Math.round(v * 10) / 10;
  const thinSheet = stock.thicknessMm <= THIN_SHEET_MAX_MM;
  const over: string[] = [];
  if (design.x > stock.widthMm + 0.5) over.push(`${r(design.x - stock.widthMm)} mm wider`);
  if (design.y > stock.depthMm + 0.5) over.push(`${r(design.y - stock.depthMm)} mm deeper`);
  if (!thinSheet && design.z > stock.thicknessMm + 0.05) over.push(`${r(design.z - stock.thicknessMm)} mm taller`);
  // A design of several parts is usually cut one part at a time, and the box
  // round the assembly says nothing about whether each fits. The machining
  // export does take the whole scene, so that figure stays; each part's comes
  // beside it, turned 90° on the board if that is what it takes.
  const parts = (scene.nodes?.length ?? 0) > 1
    ? scene.nodes.flatMap((n) => {
        const m = measurePart({ ...scene, nodes: [n] }, '+z', 100);
        if (!m) return [];
        const fitsPlan = (m.x <= stock.widthMm + 0.5 && m.y <= stock.depthMm + 0.5)
          || (m.y <= stock.widthMm + 0.5 && m.x <= stock.depthMm + 0.5);
        const fits = thinSheet ? fitsPlan : (fitsPlan && m.z <= stock.thicknessMm + 0.05);
        return [{ id: n.id, sizeMm: { width: r(m.x), depth: r(m.y), height: r(m.z) }, fits }];
      })
    : [];
  const misfits = parts.filter((p) => !p.fits).map((p) => p.id);
  const note = thinSheet
    ? (over.length
      ? `Thin sheet stock (${r(stock.thicknessMm)} mm): the assembled footprint is ${over.join(', ')} than one sheet; physics_export_cut will lay parts across sheets.`
      : undefined)
    : (over.length ? `The design is ${over.join(', ')} than your stock.` : undefined);
  const partsNote = parts.length
    ? (thinSheet
      ? (misfits.length
        ? `Thin sheet stock (${r(stock.thicknessMm)} mm): ${misfits.join(', ')} ${misfits.length === 1 ? 'exceeds' : 'exceed'} one sheet footprint; physics_export_cut (unfold, panels, or contour) lays parts flat across sheets.`
        : `Thin sheet stock (${r(stock.thicknessMm)} mm): each part's footprint fits one sheet for physics_export_cut (unfold, panels, or contour).`)
      : (misfits.length
        ? `On its own, ${misfits.join(', ')} ${misfits.length === 1 ? 'does' : 'do'} not fit the stock. designMm is the whole scene, which is what physics_export_machining cuts as one piece.`
        : 'Each part fits the stock on its own. designMm is the whole scene, which is what physics_export_machining cuts as one piece.'))
    : undefined;
  return {
    ...stock,
    designMm: { width: r(design.x), depth: r(design.y), height: r(design.z) },
    fits: over.length === 0,
    ...(note ? { note } : {}),
    ...(parts.length ? { parts, ...(partsNote ? { partsNote } : {}) } : {}),
  };
}

/**
 * Whether a scene is something being made, rather than a mechanism being
 * simulated: the stock comparison, and `parts` and `partsNote` under it, only
 * mean anything for the first. A Ferris wheel is not going to be cut from a
 * 150 mm board, and telling every mechanism which of its parts would not fit
 * the bench stock was most of the noise in its summary.
 *
 * A scene counts as fabrication when it has carve settings, is set to print
 * fidelity, or has no articulated joint anywhere (hinge, slide, ball): loose
 * parts on a bench, fixed or free. One hinge and it is a mechanism. Loose
 * parts set up as an experiment are not on a bench either: a body that
 * shatters, dents, crumples, breaks under load, is a join blob, is launched
 * with an initial velocity, runs a control script or carries an actuator says
 * the scene is there to be simulated. So is a loose body held up in the air,
 * resting on nothing: cubes about to tumble, a coin about to be flipped. Carve
 * settings and print fidelity still win over all of that.
 */
export function isFabricationScene(scene: SceneGraph, carveSettings: unknown): boolean {
  if (carveSettings) return true;
  if (scene.simFidelity === 'print') return true;
  const mechanismOrExperiment = (nodes: SceneNode[] | undefined): boolean => (nodes || []).some((n) =>
    (n.joints || []).some((j) => j.type !== 'free') || isExperimentBody(n) || mechanismOrExperiment(n.children));
  return (scene.nodes?.length ?? 0) > 0 && !mechanismOrExperiment(scene.nodes) && !dropsAnything(scene.nodes);
}

/** How far above whatever is under it a loose body may start and still count as resting there, metres. */
const RESTING_GAP_M = 0.002;

/**
 * Whether any free body starts in the air: its lowest point clear of the floor
 * and of the top of every other body under it. Parts laid out on a bench, or
 * stacked on one another, rest; a drop test does not.
 */
function dropsAnything(nodes: SceneNode[]): boolean {
  const boxes = collidingGeomBoxes(nodes);
  return nodes.some((n) => {
    if (!(n.joints || []).some((j) => j.type === 'free')) return false;
    const ids = new Set<string>();
    const collect = (b: SceneNode) => { ids.add(b.id); (b.children || []).forEach(collect); };
    collect(n);
    const own = boxes.filter((b) => ids.has(b.body));
    if (!own.length) return false;
    const minZ = Math.min(...own.map((b) => b.box.min[2]));
    if (minZ <= RESTING_GAP_M) return false;
    const lo = [Math.min(...own.map((b) => b.box.min[0])), Math.min(...own.map((b) => b.box.min[1]))];
    const hi = [Math.max(...own.map((b) => b.box.max[0])), Math.max(...own.map((b) => b.box.max[1]))];
    const restsOnSomething = boxes.some((b) => !ids.has(b.body)
      && b.box.max[2] >= minZ - RESTING_GAP_M && b.box.min[2] < minZ
      && b.box.min[0] < hi[0] && b.box.max[0] > lo[0] && b.box.min[1] < hi[1] && b.box.max[1] > lo[1]);
    return !restsOnSomething;
  });
}

/** A body (not its children) set up for a physics experiment rather than to be made. */
function isExperimentBody(n: SceneNode): boolean {
  if (n.cloth || n.bodyForm) return true;
  if (n.shatterImpulseNs != null || n.loadStrength || n.joinMaterial || n.script?.trim()) return true;
  if ((n.geoms || []).some((g) => g.dentYieldNs != null)) return true;
  return (n.joints || []).some((j) => j.crumpleTorqueNm != null || !!j.actuator
    || (j.initialVelocity || []).some((v) => v !== 0));
}

// ---------------------------------------------------------------------------
// Has the model caught up with the graph?
// ---------------------------------------------------------------------------

/** Cloth spec stripped of visual-only `rgba` and `pattern` so colour/print edits don't look stale. */
function clothPhysicsSpec(cloth: SceneNode['cloth']): unknown {
  if (!cloth) return null;
  const raw = cloth as SceneNode['cloth'] & { rgba?: unknown };
  const { pattern: _p, rgba: _r, garment, pieces, fasten, ...rest } = raw!;
  return {
    ...rest,
    ...(fasten ? { fasten: fasten.map((fa) => (fa.trim ? { ...fa, trim: { ...fa.trim, rgba: undefined } } : fa)) } : {}),
    ...(garment
      ? {
          garment: {
            ...garment,
            rgba: undefined,
            pattern: undefined,
            trims: garment.trims?.map((t) => ({ ...t, rgba: undefined })),
            pockets: garment.pockets?.map((pk) => ({ ...pk, rgba: undefined })),
            ...(typeof garment.belt === 'object' && garment.belt ? { belt: { ...garment.belt, rgba: undefined } } : {}),
            ...(garment.collar ? { collar: { ...garment.collar, rgba: undefined } } : {}),
            attached: garment.attached?.map((a) => ({ ...a, rgba: undefined, pattern: undefined })),
            inside: undefined,
            pieceFabrics: garment.pieceFabrics?.map((f) => ({ ...f, rgba: undefined, inside: undefined })),
            ...(typeof garment.lining === 'object' && garment.lining ? { lining: { ...garment.lining, rgba: undefined, pattern: undefined } } : {}),
          },
        }
      : {}),
    ...(pieces ? { pieces: pieces.map((p) => ({ ...p, rgba: undefined, pattern: undefined, trims: p.trims?.map((t) => ({ ...t, rgba: undefined })) })) } : {}),
  };
}

/**
 * Everything about one body (not its children) that changes what the compiled
 * model says about it: its pose and joints, and each geom's shape, placement,
 * weight and contact. Paint, colour and names of things are left out, so a
 * stroke of paint does not make the mass look stale.
 */
export function bodyPhysicsKey(node: SceneNode): string {
  return JSON.stringify([
    node.pos ?? null, node.quat ?? null, node.euler ?? null,
    (node.joints || []).map((j) => [j.type, j.axis ?? null, j.pos ?? null]),
    node.csgMass ?? null, node.collisionMass ?? null,
    node.bodyForm ?? null,
    clothPhysicsSpec(node.cloth),
    (node.geoms || []).map((g) => [
      g.type, g.size ?? null, g.pos ?? null, g.quat ?? null, g.euler ?? null, g.fromto ?? null,
      g.mass ?? null, g.density ?? null, g.role ?? null, g.contype ?? null, g.conaffinity ?? null,
      g.csg ?? null, g.csgDerived ?? null,
      g.type === 'mesh' ? meshChecksum(g) : null,
    ]),
  ]);
}

/** Bodies by id, at any depth. */
function indexBodies(nodes: SceneNode[] | undefined, into = new Map<string, SceneNode>()): Map<string, SceneNode> {
  for (const n of nodes || []) {
    into.set(n.id, n);
    indexBodies(n.children, into);
  }
  return into;
}

/**
 * Which bodies of `current` the model built from `built` does not describe:
 * new ones, and ones whose physics has changed since. Null `built` (nothing
 * has been compiled yet) makes every body stale.
 */
export function staleBodies(current: SceneGraph, built: SceneGraph | null): Set<string> {
  const now = indexBodies(current.nodes);
  if (built === current) return new Set();
  if (!built) return new Set(now.keys());
  const then = indexBodies(built.nodes);
  const stale = new Set<string>();
  for (const [id, node] of now) {
    const old = then.get(id);
    if (!old || (old !== node && bodyPhysicsKey(old) !== bodyPhysicsKey(node))) stale.add(id);
  }
  return stale;
}

// ---------------------------------------------------------------------------
// Bodies and geoms
// ---------------------------------------------------------------------------

/** To the micron: authored numbers come back as written, float noise does not. */
const um = (v: number[] | undefined) => v?.map((x) => (typeof x === 'number' ? +x.toFixed(6) : x));
/** Metres to millimetres (to the micron), as every MCP reply gives lengths. */
const mm = (v: number[] | undefined) => v?.map((x) => (typeof x === 'number' ? Math.round(x * 1e6) / 1e3 : x));

/**
 * How a body actually reaches the contact solver.
 *
 * Worth reporting on every body with a mesh, not just one someone asked about:
 * "collides as its convex hull" is the difference between a cup and a solid
 * billet, and it is not visible in a screenshot or a vertex count. An agent that
 * drops a ball into a container and watches it rest on thin air has no other way
 * to find out why.
 *
 * A body whose decomposition has not run yet still collides as its hull, but
 * only until it lands, a few seconds to minutes later. Reporting "convex hull"
 * then read as the verdict; it is reported as pending instead.
 */
const HOLES_COLLISION_WARNING =
  'This mesh has holes in it, so its inside cannot be told from its outside — it collides as its convex hull, and any hollow in it is solid. Close the mesh to decompose it.';
const WINDING_COLLISION_WARNING =
  'This mesh has triangles facing both ways, so its inside cannot be told from its outside — it collides as its convex hull. Fix the winding to decompose it.';
const DECIMATED_PROXY_WARNING =
  'The authored mesh is watertight, but its simplified physics collider proxy could not be decomposed cleanly — it collides as its convex hull (export/print geometry is unaffected).';

/** True when a mesh geom collides via a simplified/alternate collider proxy rather than its authored faces. */
function hasColliderProxy(g: SceneGeom): boolean {
  return Boolean(g.denseColliderOf) || (
    Boolean(g.colliderFaces?.length) &&
    Boolean(g.colliderVertices?.length) &&
    (g.faces?.length ?? 0) > (g.colliderFaces?.length ?? 0)
  );
}

/**
 * Resolves the user-facing collision warning for a body:
 * - Suppresses stale mass-change warnings once `node.mass` is explicitly set.
 * - When a dense/proxy mesh's authored geometry is watertight and only its
 *   decimated collider copy has open/non-manifold edges, avoids falsely claiming
 *   the user's authored mesh has holes (omitting the warning on static-only
 *   display bodies, or clarifying that the authored mesh is watertight).
 */
function resolveCollisionWarning(
  node: SceneNode,
  opts?: { sceneHasMovable?: boolean; authoredWatertight?: boolean },
): string | undefined {
  const raw = node.collisionWarning;
  if (!raw) return undefined;
  if (node.mass != null && raw.includes('Set a mass if you wanted the heavier figure')) {
    return undefined;
  }
  const mentionsHoles = raw.includes('This mesh has holes in it');
  const mentionsWinding = raw.includes('This mesh has triangles facing both ways');
  if (!mentionsHoles && !mentionsWinding) return raw;

  const proxyMeshes = solidMeshGeoms(node).filter(hasColliderProxy);
  if (proxyMeshes.length === 0) return raw;

  const authoredWatertight =
    opts?.authoredWatertight !== undefined
      ? opts.authoredWatertight
      : proxyMeshes.every((g) => meshIntegrity(g).watertight === true);
  if (!authoredWatertight) return raw;

  const isStatic = (node.joints?.length ?? 0) === 0;
  if (opts?.sceneHasMovable === false && isStatic && node.collision !== 'decompose') {
    const stripped = raw
      .replace(HOLES_COLLISION_WARNING, '')
      .replace(WINDING_COLLISION_WARNING, '')
      .trim();
    return stripped || undefined;
  }

  let clarified = raw
    .replace(HOLES_COLLISION_WARNING, DECIMATED_PROXY_WARNING)
    .replace(WINDING_COLLISION_WARNING, DECIMATED_PROXY_WARNING);
  if (clarified === raw) {
    clarified = DECIMATED_PROXY_WARNING;
  }
  return clarified;
}

export function collisionReport(
  node: SceneNode,
  opts?: { sceneHasMovable?: boolean; authoredWatertight?: boolean },
): Record<string, unknown> {
  if (node.cloth) return {};
  if (node.bodyForm && node.collision !== 'decompose') {
    return { collidesAs: 'body form (exact cloth SDF; hull for rigid contact)' };
  }
  const colliders = (node.geoms || []).filter(g => g.csgDerived === 'collider');
  if (collidersAreStale(node)) {
    if (opts?.sceneHasMovable === false && node.collision !== 'decompose') {
      return { collidesAs: 'static display (convex hull; decomposes automatically if a movable body is added)' };
    }
    return {
      collidesAs: colliders.length > 0
        ? `${colliders.length} convex pieces, out of date: re-decomposing`
        : 'pending: convex decomposition is still running (convex hull until it lands)',
      collisionPending: true,
    };
  }
  const effectiveCollisionWarning = resolveCollisionWarning(node, opts);
  if (colliders.length > 0) {
    const hfields = colliders.filter(g => g.type === 'hfield' && g.hfield);
    if (hfields.length > 0 && hfields.length === colliders.length) {
      const dims = hfields.map(g => `${g.hfield!.nrow}x${g.hfield!.ncol}`).join(', ');
      return {
        collidesAs: `heightfield (${dims})`,
        ...(node.collisionSolidity !== undefined ? { solidity: node.collisionSolidity } : {}),
        ...(effectiveCollisionWarning ? { collisionWarning: effectiveCollisionWarning } : {}),
      };
    }
    return {
      collidesAs: `${colliders.length} convex pieces`,
      ...(node.collisionSolidity !== undefined ? { solidity: node.collisionSolidity } : {}),
      // Slots and recesses a piece fills in, which the piece count hides.
      ...(node.collisionCavities?.length ? { cavitiesFilled: node.collisionCavities } : {}),
      // How much an opening is narrowed: what makes a close fit jam.
      ...(node.collisionIntrusion ? {
        openingsNarrowedMm: node.collisionIntrusion.mm,
        openingsNarrowed: intrusionSentence(node.collisionIntrusion),
      } : {}),
      // Material no piece covers: what a part sinks into, which narrowing never shows.
      ...(node.collisionUncovered ? {
        surfaceUncoveredMm: node.collisionUncovered.mm,
        surfaceUncovered: uncoveredSentence(node.collisionUncovered),
      } : {}),
      ...(effectiveCollisionWarning ? { collisionWarning: effectiveCollisionWarning } : {}),
    };
  }
  if (solidMeshGeoms(node).length === 0) return {};
  const filled = node.collisionSolidity !== undefined && node.collisionSolidity < SOLIDITY_DECOMPOSE_BELOW;
  return {
    collidesAs: 'convex hull',
    ...(node.collisionSolidity !== undefined ? { solidity: node.collisionSolidity } : {}),
    ...(filled ? { cavityFilled: 'This body is hollow but collides as its convex hull, so its cavity is solid to contact.' } : {}),
    ...(effectiveCollisionWarning ? { collisionWarning: effectiveCollisionWarning } : {}),
    ...(node.collisionError ? { collisionError: node.collisionError } : {}),
  };
}

/**
 * Bodies whose hollow cavities genuinely fall back to a convex hull collider.
 * Bodies that already have convex decomposition colliders (`csgDerived: 'collider'`,
 * `collisionDecomposed`, `colliderGeoms`, `role: 'collision'`, `contactClass`),
 * or whose decomposition is currently running, are excluded.
 */
export function collectFilledCavities(nodes: SceneNode[]): Array<{ body: string; solidity: number }> {
  const out: Array<{ body: string; solidity: number }> = [];
  const walk = (ns: SceneNode[]) => {
    for (const n of ns || []) {
      const geoms = n.geoms || [];
      const hasDecomposedColliders =
        Boolean(n.collisionDecomposed) ||
        Number((n as unknown as { colliderGeoms?: number }).colliderGeoms) > 0 ||
        geoms.some(
          (g: SceneGeom) =>
            g.csgDerived === 'collider' || g.role === 'collision' || Boolean(g.contactClass),
        );
      if (
        !n.cloth &&
        !(n.bodyForm && n.collision !== 'decompose') &&
        !hasDecomposedColliders &&
        !collidersAreStale(n) &&
        solidMeshGeoms(n).length > 0 &&
        n.collisionSolidity !== undefined &&
        n.collisionSolidity < SOLIDITY_DECOMPOSE_BELOW
      ) {
        out.push({ body: n.name || n.id, solidity: n.collisionSolidity });
      }
      walk(n.children || []);
    }
  };
  walk(nodes);
  return out;
}

/**
 * One geom. A capsule or cylinder written with `fromto` carries it: its size
 * is then only the radius, and `{type: 'capsule', size: [0.0012]}` alone reads
 * as the stub pill the docs warn about.
 */
export const summarizeGeom = (g: SceneGeom, opts?: { isSimulation?: boolean }) => ({
  name: g.name,
  type: g.type,
  ...(g.csg && g.csg !== 'union' ? { csg: g.csg } : {}),
  ...(g.csgDerived ? { generated: g.csgDerived } : {}),
  ...(g.role ? { role: g.role } : {}),
  ...(g.pos ? { pos: mm(g.pos) } : {}),
  ...(g.quat ? { quat: um(g.quat) } : g.euler ? { euler: um(g.euler) } : {}),
  ...(g.type === 'mesh'
    ? {
        vertCount: (g.renderVertices || g.vertices || []).length / 3,
        faceCount: (g.faces || []).length / 3,
        bbox: bboxMm(geomBboxOf(g)),
        ...meshIntegrity(g, opts),
      }
    : { size: mm(g.size), ...(g.fromto ? { fromto: mm(g.fromto) } : {}) }),
});

/*
 * What the solver uses for a body, read back from the compiled model rather
 * than worked out from the graph: densities, hand-set masses, convex pieces
 * standing in for a concave mesh and dropped source meshes all end up here,
 * and a dynamic test was the only other way to check them. The centre of mass
 * and the principal axes are in the body's own frame.
 */
/** True when every geom on the body is visual-only (and carries no explicit positive mass). */
export const isVisualOnlyNode = (node: SceneNode): boolean =>
  (node.geoms?.length ?? 0) > 0 &&
  node.geoms!.every((g) => g.role === 'visual' && !(typeof g.mass === 'number' && g.mass > 0));

const inertialOf = (model: ModelMirror | null, node: SceneNode): Record<string, unknown> | null => {
  const bId = model?._idMaps?.body?.[node.id];
  if (bId === undefined || bId < 0 || !model?.body_mass) return null;
  const r = (v: number, d: number) => +v.toPrecision(d);
  if (isVisualOnlyNode(node)) {
    const out: Record<string, unknown> = { massKg: 0 };
    if (model.body_ipos) out.comMm = [0, 1, 2].map(i => +(model.body_ipos![bId * 3 + i] * 1000).toFixed(3));
    if (model.body_inertia) out.principalInertiaKgM2 = [0, 0, 0];
    if (model.body_iquat) out.principalAxesQuat = [0, 1, 2, 3].map(i => +model.body_iquat![bId * 4 + i].toFixed(6));
    return out;
  }
  const out: Record<string, unknown> = { massKg: r(model.body_mass[bId], 6) };
  if (model.body_ipos) out.comMm = [0, 1, 2].map(i => +(model.body_ipos![bId * 3 + i] * 1000).toFixed(3));
  if (model.body_inertia) out.principalInertiaKgM2 = [0, 1, 2].map(i => r(model.body_inertia![bId * 3 + i], 6));
  if (model.body_iquat) out.principalAxesQuat = [0, 1, 2, 3].map(i => +model.body_iquat![bId * 4 + i].toFixed(6));
  return out;
};

/**
 * The geoms worth listing one by one, and a count of the rest.
 *
 * A curve track is dozens of generated segment boxes, and a decomposed body
 * dozens of convex pieces (already counted in `collidesAs`); listing each at
 * full precision was most of a 40 KB summary. `full` lists them anyway.
 */
/**
 * Counts logical socket holes from exact socket collider geoms.
 *
 * `printSplit` decomposes each cylindrical socket bore into a contiguous run of
 * `LINING_SIDES` (16) identical-size wall boxes followed by a square floor cap
 * box of matching thickness, plus surrounding face slabs — so 9 logical sockets
 * can emit 200+ collider geoms. Recognizing each wall-run + cap sequence reports
 * the true logical socket count while falling back to distinct `contactGroup`s
 * (or raw geom count) for hand-authored socket colliders.
 */
function countLogicalSockets(socketGeoms: SceneGeom[]): number {
  if (socketGeoms.length === 0) return 0;

  let bores = 0;
  let i = 0;
  while (i < socketGeoms.length) {
    const g = socketGeoms[i];
    if (g.type === 'box' && g.size && g.size.length >= 3) {
      const [sx, sy, sz] = g.size;
      const grp = g.contactGroup;
      let runEnd = i + 1;
      while (runEnd < socketGeoms.length) {
        const nxt = socketGeoms[runEnd];
        if (
          nxt.type === 'box' &&
          nxt.contactGroup === grp &&
          nxt.size &&
          nxt.size.length >= 3 &&
          Math.abs(nxt.size[0] - sx) < 1e-7 &&
          Math.abs(nxt.size[1] - sy) < 1e-7 &&
          Math.abs(nxt.size[2] - sz) < 1e-7
        ) {
          runEnd++;
        } else {
          break;
        }
      }
      const runLen = runEnd - i;
      if (runLen >= 8 && runEnd < socketGeoms.length) {
        const cap = socketGeoms[runEnd];
        if (
          cap.type === 'box' &&
          cap.contactGroup === grp &&
          cap.size &&
          cap.size.length >= 3 &&
          Math.abs(cap.size[0] - cap.size[1]) < 1e-6 &&
          Math.abs(cap.size[2] - sx) < 1e-6
        ) {
          bores++;
          i = runEnd + 1;
          continue;
        }
      }
    }
    i++;
  }

  if (bores > 0) return bores;
  const groups = new Set(socketGeoms.map((g) => g.contactGroup).filter((g) => g !== undefined));
  return groups.size > 0 ? groups.size : socketGeoms.length;
}

function geomListing(node: SceneNode, full: boolean): Record<string, unknown> {
  const geoms = node.geoms || [];
  // A split section carries dozens of exact pin and socket colliders.
  const exact = geoms.filter((g) => g.contactClass);
  const listed = geoms.filter((g) => !g.contactClass);
  const out: Record<string, unknown> = {};
  if (exact.length) {
    const pinGeoms = exact.filter((g) => g.contactClass === 'pin');
    const socketGeoms = exact.filter((g) => g.contactClass === 'socket');
    const sockets = countLogicalSockets(socketGeoms);
    out.exactColliders = {
      pins: pinGeoms.length,
      sockets,
      ...(socketGeoms.length !== sockets ? { socketGeoms: socketGeoms.length } : {}),
    };
  }
  const simOpts = node.simulation ? { isSimulation: true } : undefined;
  if (full) {
    out.geoms = listed.map((g) => summarizeGeom(g, simOpts));
    return out;
  }
  if (node.isCurve) {
    out.geoms = [];
    out.curve = {
      segments: listed.length,
      ...(node.curvePoints ? { controlPoints: node.curvePoints.length } : {}),
      ...(node.curveWidth !== undefined ? { widthMm: +(node.curveWidth * 1000).toFixed(2) } : {}),
      ...(node.curveThickness !== undefined ? { thicknessMm: +(node.curveThickness * 1000).toFixed(2) } : {}),
      ...(node.curveClosed ? { closed: true } : {}),
    };
    return out;
  }
  if (node.bodyForm) {
    const parts = listed.filter((g) => g.csgDerived !== 'collider');
    const colliders = listed.filter((g) => g.csgDerived === 'collider');
    out.geoms = [];
    out.bodyForm = {
      figure: node.bodyForm.figure,
      heightMm: Math.round(node.bodyForm.height * 1e4) / 10,
      partGeoms: parts.length,
      ...(needsBodyFormBuild(node) ? { pending: true } : {}),
    };
    if (colliders.length) out.colliderGeoms = colliders.length;
    return out;
  }
  const colliders = listed.filter((g) => g.csgDerived === 'collider');
  out.geoms = listed.filter((g) => g.csgDerived !== 'collider').map((g) => summarizeGeom(g, simOpts));
  if (colliders.length) out.colliderGeoms = colliders.length;
  return out;
}

export interface SummaryContext {
  /** The compiled model, if any. */
  model: ModelMirror | null;
  /** Bodies whose `inertial` is from an older build (see staleBodies). */
  stale?: Set<string>;
  /** List generated geoms (curve segments, convex pieces) one by one. */
  full?: boolean;
  /** World positions by body id (bodyWorldPositions), given where they differ from `pos`. */
  world?: Map<string, BodyWorldPos>;
  /** Whether the scene has at least one movable/dynamic body needing concave collision. */
  sceneHasMovable?: boolean;
}

/**
 * A body's world position, where it is not just its `pos`: a nested body's
 * pos is in its parent's frame, and a simulated one has moved.
 */
function worldPosOf(node: SceneNode, world: Map<string, BodyWorldPos> | undefined): Record<string, unknown> {
  const w = world?.get(node.id);
  if (!w) return {};
  const p = node.pos || [0, 0, 0];
  if (w.pos.every((v, i) => Math.abs(v - (p[i] ?? 0)) < 1e-6)) return {};
  return { worldPos: mm(w.pos), worldPosSource: w.source };
}

function summarizeCloth(node: SceneNode, model: ModelMirror | null, stale: boolean): Record<string, unknown> | null {
  const cloth = node.cloth;
  if (!cloth) return null;
  const name = node.name || node.id;
  const matched = (model?.flexes ?? []).filter((f) => f.name.slice(0, f.name.lastIndexOf('__')) === name);
  const draft = cloth.garment;
  return {
    kind: draft ? draft.garment : 'sheet',
    material: clothFabricName(cloth),
    ...(draft?.fitTo ? { fitTo: draft.fitTo } : {}),
    ...(cloth.layer !== undefined ? { layer: cloth.layer } : {}),
    ...(cloth.ties?.length ? { ties: cloth.ties.length } : {}),
    pieceCount: matched.length || (cloth.pieces?.length ?? 0),
    ...(matched.length
      ? {
          pieces: matched.map((f) => f.name.slice(f.name.lastIndexOf('__') + 2)),
          vertCount: matched.reduce((acc, f) => acc + f.vertnum, 0),
          triCount: matched.reduce((acc, f) => acc + f.elems.length / 3, 0),
        }
      : {}),
    ...(stale ? { stale: true } : {}),
  };
}

export const summarizeNode = (node: SceneNode, ctx: SummaryContext): Record<string, unknown> => {
  const inertial = inertialOf(ctx.model, node);
  const stale = ctx.stale?.has(node.id) ?? false;
  const csgPending = !!node.csgEnabled && hasBooleanOps(node) && csgHashOf(node) !== node.csgHash;
  const clothSummary = summarizeCloth(node, ctx.model, stale);
  const listing = geomListing(node, !!ctx.full);
  // Reuse already-computed meshIntegrity results when resolving collider-proxy
  // warnings so dense (e.g. 950k-face) meshes are never welded/analyzed twice.
  let authoredWatertight: boolean | undefined;
  if (!node.csgEnabled && node.collisionWarning && Array.isArray(listing.geoms)) {
    const proxyNames = new Set(solidMeshGeoms(node).filter(hasColliderProxy).map((g) => g.name));
    if (proxyNames.size > 0) {
      const summarized = listing.geoms as Array<{ name?: string; watertight?: unknown }>;
      const matched = summarized.filter((g) => g.name !== undefined && proxyNames.has(g.name));
      if (matched.length === proxyNames.size) {
        authoredWatertight = matched.every((g) => g.watertight === true);
      }
    }
  }
  return {
    id: node.id,
    name: node.name,
    pos: mm(node.pos),
    ...worldPosOf(node, ctx.world),
    ...(inertial ? { inertial: stale ? { ...inertial, stale: true } : inertial } : {}),
    ...(node.quat ? { quat: um(node.quat) } : {}),
    ...(node.euler ? { euler: um(node.euler) } : {}),
    ...(node.scad ? { hasScad: true } : {}),
    ...(clothSummary ? { cloth: clothSummary } : {}),
    ...(ctx.full && node.bodyForm ? {
      bodyForm: {
        figure: node.bodyForm.figure,
        heightMm: Math.round(node.bodyForm.height * 1e4) / 10,
        ...(needsBodyFormBuild(node) ? { pending: true } : {}),
      },
    } : {}),
    // Joint anchors and child bodies are in the body frame, whose origin is
    // the shape's centre of mass; this is where the cage's own origin is in
    // it, in mm (utils/latticeFrame.ts).
    ...(node.isLattice && (node.latticeOrigin ?? []).some((v) => v !== 0) ? { cageOriginMm: cageOriginInBodyMm(node) } : {}),
    ...(node.csgEnabled ? {
      csg: {
        collision: collisionModeOf(node),
        ...(csgPending ? { pending: true } : {}),
        ...(node.csgVolume !== undefined ? { volumeM3: +node.csgVolume.toFixed(8) } : {}),
        /*
         * How far the drawn solid sits from the frame its shapes were written in.
         *
         * A compiled boolean is re-origined on its own centre of mass in X and Y,
         * so a plate drawn symmetric about x=0 with a hole near one edge DRAWS a
         * few millimetres off centre — 4.5 mm, for a 200 mm plate with a 60 mm
         * bore at x=60. Sizes and the distances between features are unaffected;
         * only the mapping from these coordinates to world space is.
         *
         * It was not reported anywhere, so a caller measuring the drawn part and
         * then cutting at what it measured put the cut in the wrong place. It is
         * reported here for the same reason latticeOrigin is: it is the number you
         * need to convert, and nothing else will tell you it.
         */
        ...(csgFrameOffset(node).some((v) => v !== 0) ? { originOffsetMm: csgFrameOffset(node).map(v => +(v * 1000).toFixed(3)) } : {}),
        ...(node.csgWarning ? { warning: node.csgWarning } : {}),
        ...(node.csgError ? { error: node.csgError } : {}),
      },
    } : {}),
    ...(node.csgEnabled ? {} : collisionReport(node, { sceneHasMovable: ctx.sceneHasMovable, authoredWatertight })),
    ...(node.printPose ? { printPose: { up: node.printPose.up, spinDeg: +(node.printPose.spin * 180 / Math.PI).toFixed(2) } } : {}),
    joints: (node.joints || []).map((j) => ({ name: j.name, type: j.type })),
    ...listing,
    children: (node.children || []).map((c) => summarizeNode(c, ctx)),
  };
};

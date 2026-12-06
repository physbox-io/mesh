// ---------------------------------------------------------------------------
// The store's hardware-part actions
//
// Kept out of useStore.ts, which is big enough. The geometry and the rules —
// what a part is, where it sits in a cut, what a screw fastens — are pure
// functions in utils/hardwareParts.ts; this only takes the scene, applies them,
// and hands the result back as one undo step.
// ---------------------------------------------------------------------------

import type { HardwarePart, HardwarePartKind, SceneGraph, SceneNode } from '../types/scene';
import {
  HARDWARE_PARTS, NO_CUT_SEATS, PARTS_FOR_CUT, fasten, hardwarePartNode, quietHardwarePart, rebuildPart, screwFit, seatFor, seatPart, seatedIn,
} from '../utils/hardwareParts';
import { BEARINGS } from '../utils/hardwareSizes';
import { findNodeById } from '../utils/sceneTree';
import { addDrawerRunners, fixToPiece, rideOnRod } from '../utils/linearPlacement';
import type { PhysicsState } from './useStore';

export interface HardwarePartActions {
  /**
   * Puts a bought part in the scene and returns its id. With a body picked, it
   * goes where it is made to go if it can: into the body's first hardware cut
   * that takes it and has nothing in it yet, or — for a shaft — through a
   * picked bearing's bore. Otherwise it stands on its own at `position`.
   */
  addHardwarePart: (kind: HardwarePartKind, position: number[], targetId?: string | null, opts?: AddPartOptions) => string | null;
  /** Seats a new part in one of a body's hardware cuts. Returns its id, or null when the cut cannot take one. */
  seatHardwarePart: (hostId: string, group: string, kind?: HardwarePartKind) => string | null;
  /**
   * Changes a part's size, length or washer. A seated part's size is its cut's
   * size, so that changes the cut, and the part follows.
   */
  setHardwarePart: (partId: string, changes: Partial<Pick<HardwarePart, 'size' | 'lengthMm' | 'washer' | 'polarity'>>) => void;
  /**
   * Welds a body to a moving piece — a rail's carriage, a rod's bushing, a
   * runner's drawer member — so it rides it. Returns why not, or null.
   */
  fixToPiece: (pieceId: string, bodyId: string) => string | null;
  /** Takes a body's weld off whatever it rides. */
  unfixBody: (bodyId: string) => void;
  /** A part with a bushing housing rides the rod on the housing's line. Returns why not, or null. */
  rideOnRod: (hostId: string, group: string) => string | null;
  /** A pair of runners for a drawer standing in its cabinet. Returns their ids, or why not. */
  addDrawerRunners: (drawerId: string) => string[] | string;
}

export interface AddPartOptions {
  /** Put it exactly at `position`, not lifted to clear the floor (a part placed on something). */
  exact?: boolean;
  /**
   * With a target that has no cut for it: fix the part rigidly to the target
   * where it stands (a motor bolted to a frame, a spring standing on a plate)
   * rather than leaving it free beside it.
   */
  mount?: boolean;
}

interface Deps {
  set: (partial: Partial<PhysicsState>) => void;
  get: () => PhysicsState;
  clone: (scene: SceneGraph) => SceneGraph;
}

const newId = (kind: HardwarePartKind) => `${kind}_${Math.random().toString(36).slice(2, 10)}`;

function parentOf(nodes: SceneNode[], id: string, parent: SceneNode | null = null): SceneNode | null | undefined {
  for (const n of nodes) {
    if (n.id === id) return parent;
    const found = parentOf(n.children || [], id, n);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** A cut on `host` that takes `kind` and has nothing in it: the picked one first. */
function emptyCutFor(host: SceneNode, kind: HardwarePartKind, preferredGroup?: string): string | null {
  const groups: string[] = [];
  for (const g of host.geoms || []) {
    const h = g.hardware;
    if (!h || g.csgDerived || groups.includes(h.group)) continue;
    if (PARTS_FOR_CUT[h.kind].includes(kind) && !seatedIn(host, h.group)) groups.push(h.group);
  }
  if (kind === 'screw' || (kind as string) === 'wood_screw') {
    const prefix = `${host.id}_`;
    for (const g of host.geoms || []) {
      if (g.csgDerived || g.hardware || g.csg !== 'difference' || g.type !== 'cylinder') continue;
      if (!g.name.endsWith('_shank')) continue;
      const base = g.name.startsWith(prefix) ? g.name.slice(prefix.length, -'_shank'.length) : g.name.slice(0, -'_shank'.length);
      if (!base || groups.includes(base) || seatedIn(host, base)) continue;
      if (seatFor(host, base, kind)) groups.push(base);
    }
  }
  if (preferredGroup && groups.includes(preferredGroup)) return preferredGroup;
  return groups[0] ?? null;
}

/**
 * Seats `part`, already under `host` in `scene`, in `group`; for a screw, sizes
 * it to what it reaches and fastens that. Mutates `scene`.
 */
function seatInScene(scene: SceneGraph, host: SceneNode, part: SceneNode, group: string): boolean {
  if (!seatPart(part, host, group)) return false;
  const kind = part.hardwarePart?.kind as string | undefined;
  if (kind !== 'screw' && kind !== 'wood_screw') return true;
  const seat = seatFor(host, group, kind as HardwarePartKind);
  if (!seat || seat.gripM === undefined) return true;
  const spec = host.geoms.find((g) => g.hardware?.group === group)?.hardware;
  // Into an insert the screw comes from outside and its length is the insert's.
  if (spec?.kind === 'insert' || spec?.kind === 'insert_boss') return true;
  const fit = screwFit(scene, host, part, seat.gripM);
  rebuildPart(part, { ...part.hardwarePart!, lengthMm: fit.lengthMm });
  if (fit.target) fasten(part, host, fit.target);
  return true;
}

export function hardwarePartActions({ set, get, clone }: Deps): HardwarePartActions {
  const commit = (scene: SceneGraph, selectId: string, rebuildId: string) => {
    set({ sceneGraph: scene, selectedNodeId: selectId });
    void get().recompile(scene, rebuildId, false);
  };

  const seatNew = (hostId: string, group: string, kind?: HardwarePartKind): string | null => {
    const current = findNodeById(get().sceneGraph.nodes, hostId);
    const partKind = kind ?? (current && (() => {
      const h = current.geoms.find((g) => g.hardware?.group === group)?.hardware;
      return h ? PARTS_FOR_CUT[h.kind][0] : seatFor(current, group)?.part.kind;
    })());
    if (!current || !partKind || !seatFor(current, group, partKind)) return null;
    const scene = clone(get().sceneGraph);
    const host = findNodeById(scene.nodes, hostId)!;
    const id = newId(partKind);
    const part = hardwarePartNode({ kind: partKind, size: HARDWARE_PARTS[partKind].defaultSize }, id);
    host.children = [...(host.children || []), part];
    if (!seatInScene(scene, host, part, group)) return null;
    // The undo step once it has worked, so a refusal leaves none behind.
    get().prepareForDiscreteChange();
    commit(scene, id, id);
    return id;
  };

  /** Runs a pure edit on a clone and keeps it only when it worked. */
  const attempt = (edit: (scene: SceneGraph) => { ok: true; ids?: string[] } | { ok: false; problem: string }, selectId: string) => {
    const scene = clone(get().sceneGraph);
    const result = edit(scene);
    if (!result.ok) return result;
    get().prepareForDiscreteChange();
    commit(scene, result.ids?.[0] ?? selectId, result.ids?.[0] ?? selectId);
    return result;
  };

  return {
    seatHardwarePart: seatNew,

    fixToPiece: (pieceId, bodyId) => {
      const r = attempt((scene) => fixToPiece(scene, pieceId, bodyId), pieceId);
      return r.ok ? null : r.problem;
    },

    unfixBody: (bodyId) => {
      if (!findNodeById(get().sceneGraph.nodes, bodyId)?.weldTargetId) return;
      attempt((scene) => {
        const body = findNodeById(scene.nodes, bodyId)!;
        delete body.weldTargetId;
        delete body.weldRigid;
        return { ok: true };
      }, bodyId);
    },

    rideOnRod: (hostId, group) => {
      const r = attempt((scene) => rideOnRod(scene, hostId, group), hostId);
      return r.ok ? null : r.problem;
    },

    addDrawerRunners: (drawerId) => {
      const r = attempt((scene) => addDrawerRunners(scene, drawerId, () => newId('drawer_runner')), drawerId);
      return r.ok ? r.ids ?? [] : r.problem;
    },

    addHardwarePart: (kind, position, targetId, opts = {}) => {
      const target = targetId ? findNodeById(get().sceneGraph.nodes, targetId) : null;
      if (target && !target.hardwarePart) {
        const active = target.geoms[get().activeGeomIndex ?? -1]?.hardware?.group;
        const group = emptyCutFor(target, kind, active);
        if (group) return seatNew(target.id, group, kind);
      }
      get().prepareForDiscreteChange();
      const scene = clone(get().sceneGraph);
      const id = newId(kind);
      // A shaft through a picked bearing: fixed in its inner race, so it turns
      // with it, and its diameter is the bore's.
      const bearing = target?.hardwarePart?.kind === 'bearing' && !target.hardwarePart.piece ? findNodeById(scene.nodes, target.id) : null;
      const inner = bearing?.children.find((c) => c.hardwarePart?.piece === 'inner');
      if (kind === 'shaft' && bearing && inner) {
        const bore = String(BEARINGS[bearing.hardwarePart!.size]?.[1] ?? 8);
        const part = hardwarePartNode({ kind: 'shaft', size: bore, seat: 'bore' }, id);
        part.joints = [];
        rebuildPart(part, part.hardwarePart!);
        inner.children = [...(inner.children || []), part];
        commit(scene, id, id);
        return id;
      }
      const part = hardwarePartNode({ kind, size: HARDWARE_PARTS[kind].defaultSize }, id);
      // Just above the floor, or wherever it was dropped: it falls from there.
      part.pos = [position[0] ?? 0, position[1] ?? 0, opts.exact ? (position[2] ?? 0) : Math.max(position[2] ?? 0, 0.02)];
      if (opts.mount && target && !target.hardwarePart?.piece) {
        part.weldTargetId = target.id;
        part.weldRigid = true;
        // Fasteners driven into timber/PCBs or T-nuts tucked into extrusion
        // slots overlap their host's hull; quiet their contacts like seatPart.
        if (kind === 'screw' || (kind as string) === 'wood_screw' || (kind as string) === 'tnut') {
          quietHardwarePart(part);
        }
      }
      scene.nodes = [...scene.nodes, part];
      commit(scene, id, id);
      return id;
    },

    setHardwarePart: (partId, changes) => {
      const current = findNodeById(get().sceneGraph.nodes, partId);
      const spec = current?.hardwarePart;
      if (!current || !spec || spec.piece) return;
      const host = parentOf(get().sceneGraph.nodes, partId);
      const group = spec.seat;
      // Seated in a hardware cut (not through a bearing's bore, nor joining a
      // frame or riding a rail, nor a countersink cut which is not resized via
      // setHardwareCut).
      const inCut = !!host && !!group && !NO_CUT_SEATS.includes(group)
        && (host.geoms || []).some((g) => g.hardware?.group === group && !g.csgDerived);
      // A joining piece is sized by what it joins, and a shaft by its bore.
      if (group && NO_CUT_SEATS.includes(group) && changes.size) {
        const { size: _size, ...rest } = changes;
        changes = rest;
      }
      // The cut is what decides it: resize the cut, and the part follows it
      // (writeHardwareGroup re-seats whatever sits in a group it rewrites).
      // A rail's length is its seat's length, and a counterbore deepens and
      // widens when its screw takes a washer so the head + washer stay recessed.
      const cutKind = inCut
        ? (host!.geoms || []).find((g) => g.hardware?.group === group && !g.csgDerived)?.hardware?.kind
        : undefined;
      const syncWasherToCut = cutKind === 'counterbore' && spec.kind === 'screw'
        && changes.washer !== undefined && Boolean(changes.washer) !== Boolean(spec.washer);
      const toCut = {
        ...(inCut && changes.size && changes.size !== spec.size ? { size: changes.size } : {}),
        ...(inCut && spec.kind === 'mgn_rail' && changes.lengthMm && changes.lengthMm !== spec.lengthMm ? { lengthMm: changes.lengthMm } : {}),
        ...(syncWasherToCut ? { washer: Boolean(changes.washer) } : {}),
      };
      if (Object.keys(toCut).length) {
        get().setHardwareCut(host!.id, group!, toCut);
        const { size: _s, ...rest } = changes;
        let next = spec.kind === 'mgn_rail' ? (({ lengthMm: _l, ...r }) => r)(rest) : rest;
        if (syncWasherToCut) next = (({ washer: _w, ...r }) => r)(next);
        changes = next;
      }
      if (Object.keys(changes).length === 0) return;
      get().recordInteraction('hardware-part');
      const scene = clone(get().sceneGraph);
      const node = findNodeById(scene.nodes, partId)!;
      rebuildPart(node, { ...node.hardwarePart!, ...changes });
      commit(scene, partId, partId);
    },
  };
}

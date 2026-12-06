// The tools that work on a garment in the viewport: the sculpting brush, the
// pen that draws curves on it, and the hand that arranges it. Which garment, which tool, and their
// settings. View state, not part of a scene: what they do is saved in the
// draft (`sculpt` dabs, `curves`, `arrange`).

import { create } from 'zustand';
import type { GarmentCurve } from '../types/cloth';
import {
  recomputeOffsets,
  type SculptBrushMode,
  type SculptSessionStroke,
} from '../utils/cloth/garmentSculptSession';

export type GarmentTool = 'sculpt' | 'draw' | 'arrange';

export interface LiveClothGrabSnapshot {
  nodeId: string;
  piece: string;
  at: [number, number];
  /** World Z-up position where the cloth point was released. */
  toWorld: [number, number, number];
}

interface GarmentSculptState {
  /** Id of the garment node being worked on, or null when no tool is on. */
  target: string | null;
  tool: GarmentTool;
  /** Active sculpt brush mode. */
  brushMode: SculptBrushMode;
  /** Brush radius, metres. */
  radius: number;
  /** How far a stroke pushes the cloth out (or draws it in), metres. */
  strength: number;
  /** Draw in rather than push out (Shift flips it while held; synced with brushMode). */
  pull: boolean;
  /** Each stroke also on the other side. */
  mirror: boolean;
  /** What a drawn curve is. */
  curveKind: GarmentCurve['kind'];

  // --- Two-phase live sculpt session buffer ---
  /** Node id that owns the pending live sculpt session, or null. */
  sessionNodeId: string | null;
  /** Committed strokes in the current session (not yet baked into `draft.sculpt`). */
  strokes: SculptSessionStroke[];
  /** Redo stack for undone session strokes. */
  redoStack: SculptSessionStroke[];
  /** Live per-flexvert 3D displacement offsets (Z-up world metres). */
  offsets: Map<number, [number, number, number]>;
  /** Monotonic counter bumped whenever `offsets` mutates so `ClothPiece` re-syncs at 60 fps. */
  sessionVersion: number;

  // --- 3D garment gizmo overlays & plane highlight ---
  /** Show interactive 3D gizmos (curves, planes, darts) on the selected garment. */
  showGizmos: boolean;
  /** Currently hovered or focused seam/cut plane index for 3D plane preview emphasis. */
  highlightPlane: { kind: 'seam' | 'cut'; index: number } | null;

  // --- Unified live pin-and-arrange ---
  /** Last live cloth grab recorded during simulation playback, ready to bake into `cloth.arrange`. */
  lastLiveGrab: LiveClothGrabSnapshot | null;

  set: (patch: Partial<Omit<GarmentSculptState, 'set' | 'commitStroke' | 'bumpSession' | 'undoStroke' | 'redoStroke' | 'clearSession' | 'revertPending'>>) => void;
  /** Bump `sessionVersion` during a live drag after mutating `offsets` in place. */
  bumpSession: (nodeId: string) => void;
  /** Push a completed stroke onto the session undo stack. */
  commitStroke: (nodeId: string, stroke: SculptSessionStroke) => void;
  /** Undo the most recent session stroke. */
  undoStroke: () => void;
  /** Redo the most recently undone session stroke. */
  redoStroke: () => void;
  /** Discard or finish the live sculpt session buffer. */
  clearSession: () => void;
  /** Revert uncommitted in-place drag deltas back to the committed stroke stack. */
  revertPending: () => void;
}

export const useGarmentSculpt = create<GarmentSculptState>((set) => ({
  target: null,
  tool: 'sculpt',
  brushMode: 'inflate',
  radius: 0.08,
  strength: 0.03,
  pull: false,
  mirror: true,
  curveKind: 'seam',

  sessionNodeId: null,
  strokes: [],
  redoStack: [],
  offsets: new Map(),
  sessionVersion: 0,

  showGizmos: true,
  highlightPlane: null,
  lastLiveGrab: null,

  set: (patch) =>
    set((s) => {
      const next: Partial<GarmentSculptState> = { ...patch };
      if (patch.brushMode !== undefined && patch.pull === undefined) {
        next.pull = patch.brushMode === 'deflate';
      } else if (patch.pull !== undefined && patch.brushMode === undefined) {
        if (s.brushMode === 'inflate' || s.brushMode === 'deflate') {
          next.brushMode = patch.pull ? 'deflate' : 'inflate';
        }
      }
      return next;
    }),

  bumpSession: (nodeId) =>
    set((s) => ({
      sessionNodeId: nodeId,
      sessionVersion: s.sessionVersion + 1,
    })),

  commitStroke: (nodeId, stroke) =>
    set((s) => {
      if (!stroke.deltas.size) return s;
      const baseStrokes = s.sessionNodeId === nodeId ? s.strokes : [];
      const strokes = [...baseStrokes, stroke];
      return {
        sessionNodeId: nodeId,
        strokes,
        redoStack: [],
        offsets: recomputeOffsets(strokes),
        sessionVersion: s.sessionVersion + 1,
      };
    }),

  undoStroke: () =>
    set((s) => {
      if (!s.strokes.length) return s;
      const popped = s.strokes[s.strokes.length - 1];
      const strokes = s.strokes.slice(0, -1);
      return {
        strokes,
        redoStack: [...s.redoStack, popped],
        offsets: recomputeOffsets(strokes),
        sessionVersion: s.sessionVersion + 1,
      };
    }),

  redoStroke: () =>
    set((s) => {
      if (!s.redoStack.length) return s;
      const popped = s.redoStack[s.redoStack.length - 1];
      const redoStack = s.redoStack.slice(0, -1);
      const strokes = [...s.strokes, popped];
      return {
        strokes,
        redoStack,
        offsets: recomputeOffsets(strokes),
        sessionVersion: s.sessionVersion + 1,
      };
    }),

  clearSession: () =>
    set((s) => ({
      sessionNodeId: null,
      strokes: [],
      redoStack: [],
      offsets: new Map(),
      sessionVersion: s.sessionVersion + 1,
    })),

  revertPending: () =>
    set((s) => ({
      offsets: recomputeOffsets(s.strokes),
      sessionVersion: s.sessionVersion + 1,
    })),
}));

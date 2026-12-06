import { useMemo, useState } from 'react';
import type { GarmentAttachment, GarmentDraft, GarmentOutline } from '../../../types/cloth';
import type { FlexInfo } from '../../../workers/physicsWorkerProtocol';
import {
  addHandle,
  insertOutlinePoint,
  moveHandle,
  moveOutlinePoint,
  panelHandles,
  removeHandle,
  removeOutlinePoint,
} from '../../../utils/cloth/pieceOutline';
import { computeSeamMatches } from '../../../utils/cloth/patternSeamMatch';
import { PatternPieceSvg } from './PatternPieceSvg';
import { Check } from './garmentUi';
import { smallButtonCls } from './garmentStyle';

type V2 = [number, number];

interface PieceEntry {
  piece: string;
  flat?: FlexInfo['flat'];
}

/**
 * Dedicated pop-out / split-pane 2D Pattern Editor viewport:
 * - Resizable docked split-pane beside the 3D viewport (or full modal)
 * - Zoom/pan mm grid & rulers, symmetry axis, labeled edges
 * - Live seam-length matching table with mm deltas against sewn mates
 * - Optional synchronized editing of both sides of a sewn seam
 */
export function PatternEditorModal({
  draft,
  setDraft,
  pieces,
  names,
  current,
  onSelectPiece,
  onClose,
}: {
  draft: GarmentDraft;
  setDraft: (d: GarmentDraft, settle?: boolean) => void;
  pieces: PieceEntry[];
  names: string[];
  current: string;
  onSelectPiece: (name: string) => void;
  onClose: () => void;
}) {
  const [docked, setDocked] = useState(true);
  const [widthPx, setWidthPx] = useState(660);
  const [highlightEdge, setHighlightEdge] = useState<string | null>(null);
  const [syncMate, setSyncMate] = useState(false);

  const attached = draft.attached ?? [];
  const flex = pieces.find((p) => p.piece === current);
  const source = flex?.flat?.source;
  const ai = attached.findIndex((a) => a.name === current);
  const isPanel = !!flex?.flat && !source;
  const entry = (draft.outlines ?? []).find((o) => o.piece === current);

  const outlineOf = (f: NonNullable<FlexInfo['flat']>): V2[] =>
    f.outline.map((l) => [f.uv[l][0], f.uv[l][1]]);

  const handles = useMemo(
    () => (isPanel && flex?.flat ? panelHandles(flex.flat.uv, flex.flat.outline, entry) : []),
    [isPanel, flex, entry],
  );

  const edgeRuns = useMemo(
    () => computeSeamMatches(current, pieces),
    [current, pieces],
  );

  const setEntry = (e: GarmentOutline | null, extraMate?: GarmentOutline) => {
    let rest = (draft.outlines ?? []).filter((o) => o.piece !== current && (!extraMate || o.piece !== extraMate.piece));
    if (e) rest = [...rest, e];
    if (extraMate) rest = [...rest, extraMate];
    setDraft({ ...draft, outlines: rest.length ? rest : undefined });
  };

  const setAttached = (list: GarmentAttachment[]) =>
    setDraft({ ...draft, attached: list.length ? list : undefined });

  const handlePanelMove = (h: number, p: V2) => {
    const nextEntry = moveHandle(entry, current, handles, h, p);
    if (!syncMate || !handles[h]) {
      setEntry(nextEntry);
      return;
    }
    // Find if the moved handle sits near a sewn edge and propagate matching vertical/length shift to the mate
    const orig = handles[h];
    const du = p[0] - orig[0], dv = p[1] - orig[1];
    let bestMate: string | undefined;
    let bestD = 0.03;
    for (const er of edgeRuns) {
      if (!er.sewnTo) continue;
      for (const q of er.points) {
        const d = Math.hypot(q[0] - orig[0], q[1] - orig[1]);
        if (d < bestD) { bestD = d; bestMate = er.sewnTo; }
      }
    }
    if (bestMate) {
      const mateFlex = pieces.find((x) => x.piece === bestMate);
      if (mateFlex?.flat && !mateFlex.flat.source) {
        const mateEntry = (draft.outlines ?? []).find((o) => o.piece === bestMate);
        const mateHandles = panelHandles(mateFlex.flat.uv, mateFlex.flat.outline, mateEntry);
        // Nearest handle on mate at similar height v
        let mh = -1, mhd = Infinity;
        for (let i = 0; i < mateHandles.length; i++) {
          const d = Math.abs(mateHandles[i][1] - orig[1]);
          if (d < mhd) { mhd = d; mh = i; }
        }
        if (mh >= 0 && mhd < 0.05) {
          const mp: V2 = [mateHandles[mh][0] - du, mateHandles[mh][1] + dv];
          const nextMate = moveHandle(mateEntry, bestMate, mateHandles, mh, mp);
          setEntry(nextEntry, nextMate);
          return;
        }
      }
    }
    setEntry(nextEntry);
  };

  const containerCls = docked
    ? 'fixed top-12 bottom-3 left-3 z-40 flex flex-col bg-white/95 dark:bg-slate-900/95 backdrop-blur-md border border-slate-200 dark:border-slate-700 rounded-xl shadow-2xl overflow-hidden'
    : 'fixed inset-6 z-50 flex flex-col bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl shadow-2xl overflow-hidden';

  return (
    <div className={containerCls} style={docked ? { width: `${widthPx}px`, maxWidth: 'calc(100vw - 340px)' } : undefined}>
      {/* Header */}
      <div className="flex items-center justify-between gap-2 px-3 py-2 border-b border-slate-200 dark:border-slate-700 bg-slate-50/80 dark:bg-slate-800/60">
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-xs font-semibold text-slate-800 dark:text-slate-100">2D Pattern Editor</span>
          <span className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
            {current} · {isPanel ? `${handles.length} handles` : ai >= 0 ? `${attached[ai].outline.length} pts` : 'read-only'}
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          {docked && (
            <div className="flex items-center gap-1 text-[11px] text-slate-500">
              <button type="button" className={smallButtonCls} onClick={() => setWidthPx((w) => Math.max(460, w - 80))} title="Narrower pane">‹</button>
              <button type="button" className={smallButtonCls} onClick={() => setWidthPx((w) => Math.min(980, w + 80))} title="Wider pane">›</button>
            </div>
          )}
          <button type="button" className={smallButtonCls} onClick={() => setDocked((d) => !d)}>
            {docked ? 'Full view' : 'Split pane'}
          </button>
          <button type="button" className={smallButtonCls} onClick={onClose}>Close</button>
        </div>
      </div>

      {/* Piece tabs */}
      <div className="flex items-center gap-1 px-3 py-1.5 overflow-x-auto border-b border-slate-200/70 dark:border-slate-700/70 bg-white dark:bg-slate-900">
        {names.map((n) => (
          <button
            key={n}
            type="button"
            onClick={() => onSelectPiece(n)}
            className={`px-2 py-0.5 rounded text-[11px] font-medium whitespace-nowrap transition-colors cursor-pointer ${
              n === current
                ? 'bg-purple-600 text-white'
                : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700'
            }`}
          >
            {n}
          </button>
        ))}
      </div>

      {/* Main split: Interactive SVG + Seam-length matching sidebar */}
      <div className="flex-1 flex min-h-0 overflow-hidden">
        <div className="flex-1 p-2.5 flex flex-col gap-2 min-w-0">
          {isPanel && flex?.flat && (
            <PatternPieceSvg
              className="flex-1 min-h-0"
              interactive
              outline={outlineOf(flex.flat)}
              handles={handles}
              edgeRuns={edgeRuns}
              highlightEdge={highlightEdge}
              onMove={handlePanelMove}
              onAdd={(p) => setEntry(addHandle(entry, current, handles, p))}
              onRemove={(h) => setEntry(removeHandle(entry, current, handles, h))}
            />
          )}
          {ai >= 0 && (
            <PatternPieceSvg
              className="flex-1 min-h-0"
              interactive
              outline={flex?.flat ? outlineOf(flex.flat) : attached[ai].outline}
              handles={attached[ai].outline}
              sewn={[
                ...(attached[ai].sewn && attached[ai].sewn![0] !== attached[ai].sewn![1] ? [attached[ai].sewn!] : []),
                ...(attached[ai].tacked ?? []),
              ]}
              onMove={(k, p) => setAttached(moveOutlinePoint(attached, ai, k, p))}
              onAdd={(p) => setAttached(insertOutlinePoint(attached, ai, p))}
              onRemove={(k) => setAttached(removeOutlinePoint(attached, ai, k))}
            />
          )}
          {!isPanel && ai < 0 && (
            <div className="flex-1 flex items-center justify-center text-xs text-slate-500 dark:text-slate-400">
              {names.length === 0
                ? 'No pattern pieces available yet.'
                : 'Detach this piece in the Pattern pieces panel to edit its outline.'}
            </div>
          )}

          {/* Bottom toolbar */}
          {isPanel && (
            <div className="flex flex-wrap items-center gap-3 text-xs">
              <Check
                label="Both sides"
                tip="Mirror edits to its paired left/right panel"
                checked={entry?.mirror !== false}
                disabled={!entry}
                onChange={(v) => entry && setEntry({ ...entry, mirror: v ? undefined : false })}
              />
              <Check
                label="Sync sewn mate"
                tip="When dragging a handle on a sewn edge, move the matching mate edge handle together"
                checked={syncMate}
                onChange={setSyncMate}
              />
              <span className="text-[11px] text-slate-400 dark:text-slate-500">
                Scroll: zoom · Drag canvas: pan · Double-click: add handle · Right-click handle: remove
              </span>
              <button
                type="button"
                className={`${smallButtonCls} ml-auto`}
                disabled={!entry}
                onClick={() => setEntry(null)}
              >
                Reset piece
              </button>
            </div>
          )}
        </div>

        {/* Seam-length matching sidebar */}
        <div className="w-48 border-l border-slate-200 dark:border-slate-700 p-2.5 flex flex-col gap-2 overflow-y-auto bg-slate-50/50 dark:bg-slate-900/50">
          <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500">
            Edges &amp; Seam Match
          </div>
          {edgeRuns.length === 0 && (
            <span className="text-[11px] text-slate-400 dark:text-slate-500">No edge metadata on this piece.</span>
          )}
          {edgeRuns.map((er, i) => {
            const mismatch = er.deltaMm !== undefined && Math.abs(er.deltaMm) > 3;
            return (
              <div
                key={i}
                onMouseEnter={() => setHighlightEdge(er.label)}
                onMouseLeave={() => setHighlightEdge(null)}
                className="p-1.5 rounded border border-slate-200/80 dark:border-slate-700/80 bg-white dark:bg-slate-800/60 text-[11px] flex flex-col gap-0.5 cursor-default"
              >
                <div className="flex items-center justify-between gap-1 font-medium text-slate-700 dark:text-slate-200">
                  <span className="truncate">{er.label}</span>
                  <span className="font-mono text-slate-500 dark:text-slate-400">{Math.round(er.lengthMm)} mm</span>
                </div>
                {er.sewnTo && (
                  <div className="flex items-center justify-between gap-1 text-[10px]">
                    <span className="text-slate-500 dark:text-slate-400 truncate">↔ {er.sewnTo}</span>
                    {er.deltaMm !== undefined && (
                      <span className={`font-mono font-semibold ${mismatch ? 'text-amber-600 dark:text-amber-400' : 'text-emerald-600 dark:text-emerald-400'}`}>
                        {er.deltaMm >= 0 ? '+' : ''}{er.deltaMm.toFixed(1)} mm
                      </span>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

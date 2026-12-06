import { useRef, useState } from 'react';
import { hasSelfIntersection } from '../../../utils/cloth/pieceOutline';
import type { PatternEdgeRun } from '../../../utils/cloth/patternSeamMatch';

type V2 = [number, number];

/**
 * A pattern piece drawn flat, its handles dragged: the 2D pattern-piece
 * editor. `outline` is the piece as last cut (drawn faint), `handles` the
 * points that move it; a drag writes once, on release (one undo step).
 * Double-click on the outline adds a handle there; right-click (or
 * Alt-click) on a handle takes it away. Metres in, shown in millimetres.
 *
 * When `interactive` is true (used in the pop-out / split-pane 2D Pattern
 * Editor), supports wheel zoom, background-drag pan, mm grid/rulers,
 * symmetry axis (`u = 0`), and labeled seam-length overlays.
 */
export function PatternPieceSvg({
  outline,
  handles,
  sewn,
  edgeRuns,
  interactive = false,
  highlightEdge,
  onMove,
  onAdd,
  onRemove,
  className,
}: {
  outline: V2[];
  handles: V2[];
  /** Stretches of the outline drawn as sewn: runs of `handles` indices, from one round to another. */
  sewn?: [number, number][];
  /** Named edge runs (`neckline`, `armhole`, `side`, `hem`) with optional mate seam deltas. */
  edgeRuns?: PatternEdgeRun[];
  /** Enable wheel zoom, pan, mm grid/rulers, and symmetry axis. */
  interactive?: boolean;
  /** Highlight a specific edge label (e.g. hovered in the seam table). */
  highlightEdge?: string | null;
  onMove: (h: number, p: V2) => void;
  onAdd: (p: V2) => void;
  onRemove: (h: number) => void;
  className?: string;
}) {
  const svg = useRef<SVGSVGElement>(null);
  const [drag, setDrag] = useState<{ h: number; p: V2 } | null>(null);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState<V2>([0, 0]);
  const panRef = useRef<{ startX: number; startY: number; basePan: V2 } | null>(null);

  const shown = handles.map((q, i) => (drag?.h === i ? drag.p : q));
  const all = [...outline, ...shown];
  if (all.length < 3) return null;

  const selfIntersects = hasSelfIntersection(shown);

  const u0 = Math.min(...all.map((q) => q[0])), u1 = Math.max(...all.map((q) => q[0]));
  const v0 = Math.min(...all.map((q) => q[1])), v1 = Math.max(...all.map((q) => q[1]));
  const span = Math.max(u1 - u0, v1 - v0, 0.02), pad = span * (interactive ? 0.22 : 0.16);
  const W = interactive ? 640 : 260;
  const baseK = W / (span + 2 * pad);
  const H = interactive
    ? 520
    : Math.max(120, Math.min(340, (v1 - v0 + 2 * pad) * baseK));

  // Center the piece in the interactive canvas, then apply zoom & pan
  const cu = 0.5 * (u0 + u1), cv = 0.5 * (v0 + v1);
  const k = interactive
    ? Math.min(W / (u1 - u0 + 2 * pad), H / (v1 - v0 + 2 * pad)) * zoom
    : baseK;
  const X = (u: number) => (interactive ? W * 0.5 + (u - cu) * k + pan[0] : (u - u0 + pad) * k);
  const Y = (v: number) => (interactive ? H * 0.5 - (v - cv) * k + pan[1] : H - (v - v0 + pad) * k);

  const toFlat = (e: { clientX: number; clientY: number }): V2 | null => {
    const r = svg.current?.getBoundingClientRect();
    if (!r) return null;
    const sx = ((e.clientX - r.left) / r.width) * W;
    const sy = ((e.clientY - r.top) / r.height) * H;
    if (interactive) {
      return [(sx - W * 0.5 - pan[0]) / k + cu, (H * 0.5 + pan[1] - sy) / k + cv];
    }
    return [sx / k + u0 - pad, (H - sy) / k + v0 - pad];
  };

  const path = (pts: V2[]) => pts.map((q, i) => `${i ? 'L' : 'M'}${X(q[0]).toFixed(1)},${Y(q[1]).toFixed(1)}`).join(' ') + ' Z';
  const run = (a: number, b: number) => {
    const out: V2[] = [];
    for (let i = a; ; i = (i + 1) % shown.length) {
      out.push(shown[i]);
      if (i === b || out.length > shown.length) break;
    }
    return out;
  };

  // Grid & ruler ticks in metres (step 50mm or 20mm depending on zoom)
  const gridStep = interactive ? (k > 1400 ? 0.02 : 0.05) : 0;
  const uMinVis = interactive ? (-W * 0.5 - pan[0]) / k + cu : u0;
  const uMaxVis = interactive ? (W * 0.5 - pan[0]) / k + cu : u1;
  const vMinVis = interactive ? (H * 0.5 + pan[1] - H) / k + cv : v0;
  const vMaxVis = interactive ? (H * 0.5 + pan[1]) / k + cv : v1;
  const gridUs: number[] = [];
  const gridVs: number[] = [];
  if (interactive && gridStep > 0) {
    const startU = Math.floor(uMinVis / gridStep) * gridStep;
    for (let u = startU; u <= uMaxVis + 1e-6 && gridUs.length < 60; u += gridStep) gridUs.push(u);
    const startV = Math.floor(vMinVis / gridStep) * gridStep;
    for (let v = startV; v <= vMaxVis + 1e-6 && gridVs.length < 60; v += gridStep) gridVs.push(v);
  }

  const handleR = interactive ? 5.2 : 3.6;

  return (
    <div className={`relative ${className ?? ''}`}>
      <svg
        ref={svg}
        viewBox={`0 0 ${W} ${H.toFixed(0)}`}
        className={`w-full h-full rounded-md bg-white dark:bg-slate-950 border ${selfIntersects ? 'border-red-500' : 'border-slate-200 dark:border-slate-700'} touch-none select-none`}
        onWheel={(e) => {
          if (!interactive) return;
          e.preventDefault();
          const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
          setZoom((z) => Math.max(0.4, Math.min(8, z * factor)));
        }}
        onPointerDown={(e) => {
          if (!interactive) return;
          if (e.button === 1 || (e.button === 0 && !drag)) {
            (e.currentTarget as Element).setPointerCapture?.(e.pointerId);
            panRef.current = { startX: e.clientX, startY: e.clientY, basePan: pan };
          }
        }}
        onPointerMove={(e) => {
          if (drag) {
            const p = toFlat(e);
            if (p) setDrag({ h: drag.h, p });
            return;
          }
          if (interactive && panRef.current && svg.current) {
            const r = svg.current.getBoundingClientRect();
            const dx = ((e.clientX - panRef.current.startX) / r.width) * W;
            const dy = ((e.clientY - panRef.current.startY) / r.height) * H;
            setPan([panRef.current.basePan[0] + dx, panRef.current.basePan[1] + dy]);
          }
        }}
        onPointerUp={() => {
          panRef.current = null;
          if (drag) {
            onMove(drag.h, drag.p);
            setDrag(null);
          }
        }}
        onPointerCancel={() => {
          panRef.current = null;
          if (drag) {
            onMove(drag.h, drag.p);
            setDrag(null);
          }
        }}
        onDoubleClick={(e) => {
          const p = toFlat(e);
          if (p) onAdd(p);
        }}
      >
        <title>Drag a point to move the outline; double-click on it to add a point; right-click a point to take it away.</title>

        {/* Interactive mm grid, rulers, and u = 0 symmetry axis */}
        {interactive && (
          <g className="pointer-events-none">
            {gridUs.map((u, i) => {
              const x = X(u);
              const isAxis = Math.abs(u) < 1e-5;
              return (
                <g key={`gu${i}`}>
                  <line x1={x} y1={0} x2={x} y2={H}
                    className={isAxis ? 'stroke-purple-400/60 dark:stroke-purple-500/50' : 'stroke-slate-200/70 dark:stroke-slate-800/80'}
                    strokeWidth={isAxis ? 1.2 : 0.75} strokeDasharray={isAxis ? '5 3' : undefined} />
                  <text x={x + 2} y={11} className="fill-slate-400 dark:fill-slate-500 text-[9px] font-mono">
                    {Math.round(u * 1000)}
                  </text>
                </g>
              );
            })}
            {gridVs.map((v, i) => {
              const y = Y(v);
              return (
                <g key={`gv${i}`}>
                  <line x1={0} y1={y} x2={W} y2={y} className="stroke-slate-200/70 dark:stroke-slate-800/80" strokeWidth={0.75} />
                  <text x={3} y={y - 2} className="fill-slate-400 dark:fill-slate-500 text-[9px] font-mono">
                    {Math.round(v * 1000)}
                  </text>
                </g>
              );
            })}
          </g>
        )}

        {/* Base cut outline */}
        <path d={path(outline)} className="fill-purple-100/70 dark:fill-purple-900/30 stroke-slate-400 dark:stroke-slate-500" strokeWidth={1} />

        {/* Live edited handle polygon */}
        <path
          d={path(shown)}
          fill="none"
          className={selfIntersects ? 'stroke-red-600 dark:stroke-red-400' : 'stroke-purple-600 dark:stroke-purple-400'}
          strokeWidth={interactive ? 1.6 : 1.2}
          strokeDasharray="4 2"
        />

        {/* Named edge runs + seam length deltas */}
        {(edgeRuns ?? []).map((er, i) => {
          const isHi = highlightEdge === er.label;
          const mismatch = er.deltaMm !== undefined && Math.abs(er.deltaMm) > 3;
          const strokeCls = isHi
            ? 'stroke-amber-500'
            : er.sewnTo
              ? (mismatch ? 'stroke-amber-500 dark:stroke-amber-400' : 'stroke-emerald-600 dark:stroke-emerald-400')
              : 'stroke-sky-500/80 dark:stroke-sky-400/80';
          return (
            <g key={`er${i}`} className="pointer-events-none">
              <polyline
                points={er.points.map((q) => `${X(q[0]).toFixed(1)},${Y(q[1]).toFixed(1)}`).join(' ')}
                fill="none"
                className={strokeCls}
                strokeWidth={isHi ? 3.5 : interactive ? 2.4 : 1.8}
              />
              {interactive && (
                <text
                  x={X(er.midpoint[0])}
                  y={Y(er.midpoint[1]) - 5}
                  textAnchor="middle"
                  className="fill-slate-700 dark:fill-slate-200 text-[10px] font-semibold"
                >
                  {er.label} ({Math.round(er.lengthMm)}mm{er.deltaMm !== undefined ? ` ${er.deltaMm >= 0 ? '+' : ''}${er.deltaMm.toFixed(1)}` : ''})
                </text>
              )}
            </g>
          );
        })}

        {/* Attached piece sewn runs */}
        {(sewn ?? []).map(([a, b], i) => (
          <polyline
            key={i}
            points={run(a, b).map((q) => `${X(q[0]).toFixed(1)},${Y(q[1]).toFixed(1)}`).join(' ')}
            fill="none"
            className="stroke-emerald-600 dark:stroke-emerald-400"
            strokeWidth={2.4}
          >
            <title>sewn on</title>
          </polyline>
        ))}

        {/* Draggable outline handles */}
        {shown.map((q, i) => (
          <circle
            key={i}
            cx={X(q[0])}
            cy={Y(q[1])}
            r={drag?.h === i ? handleR + 1.5 : handleR}
            className="fill-white dark:fill-slate-900 stroke-purple-600 dark:stroke-purple-400 cursor-move"
            strokeWidth={1.6}
            onPointerDown={(e) => {
              if (e.button !== 0 || e.altKey) return;
              e.stopPropagation();
              (e.target as Element).setPointerCapture?.(e.pointerId);
              setDrag({ h: i, p: q });
            }}
            onClick={(e) => { if (e.altKey) { e.stopPropagation(); onRemove(i); } }}
            onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); onRemove(i); }}
            onDoubleClick={(e) => e.stopPropagation()}
          >
            <title>{`Handle ${i + 1}: ${Math.round(q[0] * 1000)}, ${Math.round(q[1] * 1000)} mm`}</title>
          </circle>
        ))}
      </svg>

      {interactive && (
        <div className="absolute bottom-2 right-2 flex items-center gap-1 bg-white/90 dark:bg-slate-900/90 border border-slate-200 dark:border-slate-700 rounded px-1.5 py-0.5 text-[11px] text-slate-700 dark:text-slate-200">
          <button type="button" className="px-1 hover:text-purple-600 cursor-pointer" onClick={() => setZoom((z) => Math.max(0.4, z / 1.25))} title="Zoom out">−</button>
          <span className="font-mono text-slate-600 dark:text-slate-300 w-10 text-center">{Math.round(zoom * 100)}%</span>
          <button type="button" className="px-1 hover:text-purple-600 cursor-pointer" onClick={() => setZoom((z) => Math.min(8, z * 1.25))} title="Zoom in">+</button>
          <button type="button" className="px-1 text-slate-500 hover:text-purple-600 cursor-pointer border-l border-slate-200 dark:border-slate-700" onClick={() => { setZoom(1); setPan([0, 0]); }} title="Reset view">Fit</button>
        </div>
      )}

      {selfIntersects && (
        <div className="absolute top-2 left-2 px-2 py-0.5 rounded bg-red-600/90 text-white text-[10px] font-semibold pointer-events-none">
          Outline self-intersects (auto-clamped on rebuild)
        </div>
      )}
    </div>
  );
}

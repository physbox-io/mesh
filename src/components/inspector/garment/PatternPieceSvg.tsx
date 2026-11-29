import { useRef, useState } from 'react';

type V2 = [number, number];

/**
 * A pattern piece drawn flat, its handles dragged: the 2D pattern-piece
 * editor. `outline` is the piece as last cut (drawn faint), `handles` the
 * points that move it; a drag writes once, on release (one undo step).
 * Double-click on the outline adds a handle there; right-click (or
 * Alt-click) on a handle takes it away. Metres in, shown in millimetres.
 */
export function PatternPieceSvg({ outline, handles, sewn, onMove, onAdd, onRemove }: {
  outline: V2[]; handles: V2[];
  /** Stretches of the outline drawn as sewn: runs of `handles` indices, from one round to another. */
  sewn?: [number, number][];
  onMove: (h: number, p: V2) => void; onAdd: (p: V2) => void; onRemove: (h: number) => void;
}) {
  const svg = useRef<SVGSVGElement>(null);
  const [drag, setDrag] = useState<{ h: number; p: V2 } | null>(null);
  const all = [...outline, ...handles];
  if (all.length < 3) return null;
  const u0 = Math.min(...all.map((q) => q[0])), u1 = Math.max(...all.map((q) => q[0]));
  const v0 = Math.min(...all.map((q) => q[1])), v1 = Math.max(...all.map((q) => q[1]));
  const span = Math.max(u1 - u0, v1 - v0, 0.02), pad = span * 0.12;
  const W = 260, k = W / (span + 2 * pad), H = Math.max(120, Math.min(340, (v1 - v0 + 2 * pad) * k));
  const X = (u: number) => (u - u0 + pad) * k, Y = (v: number) => H - (v - v0 + pad) * k;
  const toFlat = (e: { clientX: number; clientY: number }): V2 | null => {
    const r = svg.current?.getBoundingClientRect();
    if (!r) return null;
    const sx = ((e.clientX - r.left) / r.width) * W, sy = ((e.clientY - r.top) / r.height) * H;
    return [sx / k + u0 - pad, (H - sy) / k + v0 - pad];
  };
  const shown = handles.map((q, i) => (drag?.h === i ? drag.p : q));
  const path = (pts: V2[]) => pts.map((q, i) => `${i ? 'L' : 'M'}${X(q[0]).toFixed(1)},${Y(q[1]).toFixed(1)}`).join(' ') + ' Z';
  const run = (a: number, b: number) => { const out: V2[] = []; for (let i = a; ; i = (i + 1) % shown.length) { out.push(shown[i]); if (i === b || out.length > shown.length) break; } return out; };
  return (
    <svg ref={svg} viewBox={`0 0 ${W} ${H.toFixed(0)}`} className="w-full rounded-md bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 touch-none select-none"
      onPointerMove={(e) => { if (!drag) return; const p = toFlat(e); if (p) setDrag({ h: drag.h, p }); }}
      onPointerUp={() => { if (drag) { onMove(drag.h, drag.p); setDrag(null); } }}
      onPointerLeave={() => { if (drag) { onMove(drag.h, drag.p); setDrag(null); } }}
      onDoubleClick={(e) => { const p = toFlat(e); if (p) onAdd(p); }}>
      <title>Drag a point to move the outline; double-click on it to add a point; right-click a point to take it away.</title>
      <path d={path(outline)} className="fill-purple-100/70 dark:fill-purple-900/30 stroke-slate-400 dark:stroke-slate-500" strokeWidth={1} />
      <path d={path(shown)} fill="none" className="stroke-purple-600 dark:stroke-purple-400" strokeWidth={1.2} strokeDasharray="4 2" />
      {(sewn ?? []).map(([a, b], i) => <polyline key={i} points={run(a, b).map((q) => `${X(q[0]).toFixed(1)},${Y(q[1]).toFixed(1)}`).join(' ')} fill="none" className="stroke-emerald-600 dark:stroke-emerald-400" strokeWidth={2.4}><title>sewn on</title></polyline>)}
      {shown.map((q, i) => (
        <circle key={i} cx={X(q[0])} cy={Y(q[1])} r={drag?.h === i ? 5 : 3.6} className="fill-white dark:fill-slate-900 stroke-purple-600 dark:stroke-purple-400 cursor-move" strokeWidth={1.5}
          onPointerDown={(e) => { if (e.button !== 0 || e.altKey) return; e.stopPropagation(); (e.target as Element).setPointerCapture?.(e.pointerId); setDrag({ h: i, p: q }); }}
          onClick={(e) => { if (e.altKey) { e.stopPropagation(); onRemove(i); } }}
          onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); onRemove(i); }}
          onDoubleClick={(e) => e.stopPropagation()}>
          <title>{`${Math.round(q[0] * 1000)}, ${Math.round(q[1] * 1000)} mm`}</title>
        </circle>
      ))}
    </svg>
  );
}

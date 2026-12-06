import { useEffect, useMemo } from 'react';
import type { GarmentDraft } from '../../types/cloth';
import { useGarmentSculpt } from '../../store/garmentSculptStore';
import { useStore } from '../../store/useStore';
import {
  consolidateSessionToDabs,
  estimateSessionPeakCurvature,
  type SculptBrushMode,
} from '../../utils/cloth/garmentSculptSession';
import { garmentFlexesOf, garmentWorldMatrix } from '../scene/useClothSculpt';
import type { DataMirror } from '../../types/sceneLayer';
import { walkBodiesWorld } from '../../utils/bodyWorld';
import type { SceneNode } from '../../types/scene';
import { RangeInput } from '../RangeInput';
import { SliderValue } from '../SliderValue';

const label = 'text-xs text-slate-500 dark:text-slate-400 font-medium';

const BRUSHES: { id: SculptBrushMode; label: string; tip: string }[] = [
  { id: 'inflate', label: 'Inflate', tip: 'Push cloth outward along surface normal (Shift flips to Deflate)' },
  { id: 'deflate', label: 'Deflate', tip: 'Draw cloth inward along surface normal (Shift flips to Inflate)' },
  { id: 'grab', label: 'Grab', tip: 'Pull and move a region of cloth directionally' },
  { id: 'smooth', label: 'Smooth', tip: 'Relax and blend live sculpt displacements' },
  { id: 'erase', label: 'Erase', tip: 'Restore live sculpted vertices back toward their draped shape' },
];

/**
 * Two-phase interactive 3D garment sculpting:
 * - Phase 1: live 60 fps main-thread deformation with Inflate, Deflate, Grab,
 *   Smooth & Erase brushes and per-stroke Undo/Redo.
 * - Phase 2: "Apply & Re-drape" back-projects displaced flexverts to un-draped
 *   shell coordinates (`restPos`), consolidates them into `draft.sculpt`, and
 *   triggers a single clean worker rebuild.
 */
export function GarmentSculptPanel({ nodeId, draft, setDraft }: { nodeId: string; draft: GarmentDraft; setDraft: (d: GarmentDraft, settle?: boolean) => void }) {
  const brush = useGarmentSculpt();
  const isPlaying = useStore((s) => s.isPlaying);
  const on = brush.target === nodeId && brush.tool === 'sculpt';
  const isSessionOwner = brush.sessionNodeId === nodeId;
  const strokeCount = isSessionOwner ? brush.strokes.length : 0;
  const redoCount = isSessionOwner ? brush.redoStack.length : 0;

  // Off when the garment is no longer the one shown.
  useEffect(() => () => {
    const st = useGarmentSculpt.getState();
    if (st.target === nodeId) st.set({ target: null });
    if (st.sessionNodeId === nodeId) st.clearSession();
  }, [nodeId]);

  // Ctrl+Z / Ctrl+Shift+Z for live sculpt session undo/redo while sculpting.
  useEffect(() => {
    if (!on) return;
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== 'z') return;
      const st = useGarmentSculpt.getState();
      if (st.sessionNodeId !== nodeId) return;
      if (e.shiftKey) {
        if (st.redoStack.length) { e.preventDefault(); e.stopPropagation(); st.redoStroke(); }
      } else {
        if (st.strokes.length) { e.preventDefault(); e.stopPropagation(); st.undoStroke(); }
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [on, nodeId]);

  const curvature = useMemo(() => {
    if (!isSessionOwner || !strokeCount) return { peakRad: 0, willAutoDart: false };
    const nodes = useStore.getState().sceneGraph?.nodes;
    let node: SceneNode | undefined;
    walkBodiesWorld(nodes, (n) => { if (n.id === nodeId) node = n; });
    const data = useStore.getState().data as DataMirror | null;
    if (!node || !data?.flexvert_xpos) return { peakRad: 0, willAutoDart: false };
    const flexes = garmentFlexesOf(node);
    return estimateSessionPeakCurvature(flexes, data.flexvert_xpos, brush.offsets, brush.radius);
    // Recompute when sessionVersion changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isSessionOwner, strokeCount, brush.sessionVersion, brush.radius, nodeId]);

  const applyAndRedrape = () => {
    const st = useGarmentSculpt.getState();
    if (st.sessionNodeId !== nodeId || !st.offsets.size) {
      st.clearSession();
      return;
    }
    const nodes = useStore.getState().sceneGraph?.nodes;
    let node: SceneNode | undefined;
    walkBodiesWorld(nodes, (n) => { if (n.id === nodeId) node = n; });
    const world = garmentWorldMatrix(nodeId);
    const data = useStore.getState().data as DataMirror | null;
    if (!node || !world || !data?.flexvert_xpos) {
      st.clearSession();
      return;
    }
    const inv = world.clone().invert();
    const flexes = garmentFlexesOf(node);
    const merged = consolidateSessionToDabs(
      draft.sculpt ?? [],
      st.offsets,
      flexes,
      data.flexvert_xpos,
      inv,
      st.radius,
      st.mirror,
    );
    st.clearSession();
    setDraft({ ...draft, sculpt: merged.length ? merged : undefined });
  };

  const dabs = draft.sculpt?.length ?? 0;
  const seg = (active: boolean) => `flex-1 py-1 px-1 transition-colors cursor-pointer ${active ? 'bg-purple-600 text-white' : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'}`;
  const smallBtn = 'px-2 py-1 text-[11px] font-medium rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40 cursor-pointer disabled:cursor-default';

  return (
    <div className="flex flex-col gap-1.5 pt-1 border-t border-slate-200/70 dark:border-slate-700/70">
      <label className="text-[10px] font-semibold text-slate-400 dark:text-slate-500 uppercase tracking-wider">Silhouette</label>
      <button onClick={() => { if (!on && isPlaying) useStore.getState().togglePlay(); brush.set({ target: on ? null : nodeId, tool: 'sculpt' }); }}
        title="Drag on the garment at 60 fps to sculpt its shape; click Apply & Re-drape to re-cut and simulate."
        className={`w-full text-xs font-semibold py-1.5 rounded-md border transition-colors cursor-pointer ${on ? 'bg-purple-600 border-purple-600 text-white' : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800'}`}>
        {on ? (isPlaying ? 'Sculpt paused (simulation running)' : 'Sculpting live: drag on garment') : 'Sculpt on the garment'}
      </button>
      {on && (
        <>
          <div className="flex rounded-lg border border-slate-200 dark:border-slate-700 overflow-hidden text-[10px] font-semibold">
            {BRUSHES.map((b) => (
              <button key={b.id} type="button" title={b.tip} className={seg(brush.brushMode === b.id)} onClick={() => brush.set({ brushMode: b.id })}>
                {b.label}
              </button>
            ))}
          </div>
          <Slider title="Size" tip="Radius of the brush" value={brush.radius} min={0.02} max={0.3} step={0.005} onChange={(v) => brush.set({ radius: v })} />
          <Slider title="Amount" tip="Strength of each brush stroke" value={brush.strength} min={0.005} max={0.12} step={0.001} onChange={(v) => brush.set({ strength: v })} />
          <div className="flex items-center justify-between gap-2">
            <label className="flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-300 cursor-pointer" title="Each stroke on both sides, mirrored across the centre">
              <input type="checkbox" className="accent-purple-600" checked={brush.mirror} onChange={(e) => brush.set({ mirror: e.target.checked })} />
              Both sides
            </label>
            <label className="flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-300 cursor-pointer" title="Automatically slice flattening darts where sculpted dome curvature exceeds 0.14 rad">
              <input type="checkbox" className="accent-purple-600" checked={draft.sculptAutoDarts !== false} onChange={(e) => setDraft({ ...draft, sculptAutoDarts: e.target.checked ? undefined : false })} />
              Auto-darts
            </label>
          </div>
          {(strokeCount > 0 || redoCount > 0) && (
            <div className="flex flex-col gap-1.5 p-2 rounded-md bg-purple-50/70 dark:bg-purple-950/30 border border-purple-200 dark:border-purple-800/60">
              <div className="flex items-center justify-between text-[11px] text-purple-800 dark:text-purple-200">
                <span>{strokeCount} pending stroke{strokeCount === 1 ? '' : 's'}</span>
                <div className="flex items-center gap-1">
                  <button type="button" className={smallBtn} disabled={!strokeCount} onClick={() => brush.undoStroke()} title="Undo last sculpt stroke (Ctrl+Z)">Undo</button>
                  <button type="button" className={smallBtn} disabled={!redoCount} onClick={() => brush.redoStroke()} title="Redo sculpt stroke (Ctrl+Shift+Z)">Redo</button>
                </div>
              </div>
              {curvature.willAutoDart && (
                <div className="text-[11px] px-1.5 py-1 rounded bg-amber-100/80 dark:bg-amber-900/40 text-amber-800 dark:text-amber-200">
                  Dome curvature {(curvature.peakRad).toFixed(2)} rad (&gt; 0.14): {draft.sculptAutoDarts !== false ? 'auto-darts will be sliced on Apply' : 'auto-darts off (fabric will ease/stretch)'}
                </div>
              )}
              <div className="flex items-center gap-1.5">
                <button type="button" onClick={applyAndRedrape} disabled={!strokeCount}
                  className="flex-1 text-xs font-semibold py-1.5 rounded-md bg-purple-600 hover:bg-purple-700 disabled:opacity-40 text-white transition-colors cursor-pointer">
                  Apply &amp; Re-drape
                </button>
                <button type="button" onClick={() => brush.clearSession()} className={smallBtn} title="Discard pending live strokes">
                  Discard
                </button>
              </div>
            </div>
          )}
        </>
      )}
      {dabs > 0 && (
        <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
          <span>{dabs} dab{dabs === 1 ? '' : 's'} sculpted</span>
          <button className="text-purple-700 dark:text-purple-400 hover:underline cursor-pointer" title="Take away all the sculpting: back to the plain draft" onClick={() => { brush.clearSession(); setDraft({ ...draft, sculpt: undefined }); }}>Clear</button>
        </div>
      )}
    </div>
  );
}

function Slider({ title, tip, value, min, max, step, onChange }: { title: string; tip: string; value: number; min: number; max: number; step: number; onChange: (v: number) => void }) {
  return (
    <div className="flex flex-col gap-1" title={tip}>
      <div className="flex items-center justify-between gap-1">
        <span className={label}>{title}</span>
        <SliderValue value={value} onChange={onChange} decimals={0} unit="mm" scale={1000} min={min} max={max} className="text-xs text-slate-500 dark:text-slate-400" />
      </div>
      <RangeInput min={min} max={max} step={step} value={value} onChange={onChange} className="w-full cursor-pointer accent-purple-600" />
    </div>
  );
}

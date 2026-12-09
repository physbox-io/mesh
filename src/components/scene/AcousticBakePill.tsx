import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Check, Loader2, Waves } from 'lucide-react';
import {
  getAcousticsIrBakeStatus,
  subscribeAcousticsIrBakeStatus,
} from '../../utils/acoustics/fdtdBodyIrGpu';

/** Skip sub-60 ms instant hits; real 150–300 ms WebGPU stereo bakes show cleanly. */
const SHOW_AFTER_MS = 60;
/** Brief "Stereo IR ready" hold after a visible bake finishes before fading out. */
const DONE_HOLD_MS = 1100;
/** CSS fade-out duration before unmounting the pill. */
const FADE_OUT_MS = 300;

type PillPhase = 'hidden' | 'baking' | 'done' | 'fading';

/**
 * Subtle viewport HUD pill shown while WebGPU bakes a high-resolution orthotropic
 * stereo body impulse response (e.g., after sculpting an f-hole, thinning a top plate,
 * or moving a soundpost/bridge), then briefly confirms and fades out cleanly.
 */
export function AcousticBakePill() {
  const status = useSyncExternalStore(
    subscribeAcousticsIrBakeStatus,
    getAcousticsIrBakeStatus,
    getAcousticsIrBakeStatus,
  );
  const busy = status.bakingCount > 0;
  const [phase, setPhase] = useState<PillPhase>('hidden');
  const wasShownDuringBakeRef = useRef(false);
  const completedBeforeBakeRef = useRef(status.completedCount);

  useEffect(() => {
    if (busy) {
      if (phase === 'hidden' || phase === 'done' || phase === 'fading') {
        completedBeforeBakeRef.current = status.completedCount;
        const showTimer = setTimeout(() => {
          wasShownDuringBakeRef.current = true;
          setPhase('baking');
        }, SHOW_AFTER_MS);
        return () => clearTimeout(showTimer);
      }
      return;
    }

    // Idle transition: if we showed the baking pill and a bake actually completed,
    // display a brief non-intrusive "Stereo IR ready" confirmation and fade out cleanly.
    if (wasShownDuringBakeRef.current) {
      wasShownDuringBakeRef.current = false;
      if (status.completedCount > completedBeforeBakeRef.current) {
        setPhase('done');
        const fadeTimer = setTimeout(() => setPhase('fading'), DONE_HOLD_MS);
        const hideTimer = setTimeout(() => setPhase('hidden'), DONE_HOLD_MS + FADE_OUT_MS);
        return () => {
          clearTimeout(fadeTimer);
          clearTimeout(hideTimer);
        };
      }
      setPhase('hidden');
    }
    return;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [busy, status.completedCount]);

  if (phase === 'hidden') return null;

  const isDone = phase === 'done' || phase === 'fading';
  const label = isDone ? status.lastBodyLabel : status.activeBodyLabel;

  return (
    <div
      role="status"
      aria-live="polite"
      className={`bg-white/88 dark:bg-slate-900/88 text-slate-700 dark:text-slate-200 border border-slate-200/80 dark:border-slate-800/80 px-3 py-1 rounded-full shadow-sm flex items-center gap-2 text-[11px] font-medium backdrop-blur-md transition-opacity duration-300 pointer-events-none ${
        phase === 'fading' ? 'opacity-0' : 'opacity-100'
      }`}
    >
      {isDone ? (
        <Check className="w-3.5 h-3.5 text-emerald-500 dark:text-emerald-400 shrink-0" />
      ) : (
        <Loader2 className="w-3.5 h-3.5 text-teal-500 dark:text-teal-400 animate-spin shrink-0" />
      )}
      <Waves className="w-3.5 h-3.5 text-teal-500/80 dark:text-teal-400/80 shrink-0" />
      <span className="tracking-wide whitespace-nowrap">
        {isDone ? 'Stereo IR ready' : 'Baking stereo IR'}
      </span>
      {label && (
        <span className="text-slate-400 dark:text-slate-500 truncate max-w-[9rem]">
          · {label}
        </span>
      )}
      {isDone && status.lastBakeMs !== null && (
        <span className="text-slate-400 dark:text-slate-500 tabular-nums">
          ({status.lastBakeMs} ms)
        </span>
      )}
    </div>
  );
}

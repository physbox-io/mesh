import type { BodyFormMeasurements } from '../../types/cloth';
import { sizeChanges, sizeChartsFor } from '../../utils/cloth/bodyFormSize';

/**
 * A standard size for a dress form: picking one sets its measurements to
 * that size's (sizeCharts.ts), keeping the pose; any of them can then be
 * changed, and the card says which were.
 */
export function BodyFormSizePicker({ m, onPick }: { m: BodyFormMeasurements; onPick: (size: string | null) => void }) {
  const changed = sizeChanges(m);
  const groups = (['female', 'male'] as const).map((figure) => ({ figure, charts: sizeChartsFor(figure) }));
  // A figure's EU sizes overlap the other's: the option's value says whose.
  const value = m.size ? `${m.figure === 'female' ? 'women' : 'men'} ${m.size}` : '';
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center justify-between gap-2" title="A standard size: sets the measurements to that size's body measurements (UK, US, EU charts); change any of them after">
        <label className="text-xs text-slate-500 dark:text-slate-400 font-medium shrink-0">Size</label>
        <select
          aria-label="Standard size"
          value={value}
          onChange={(e) => onPick(e.target.value || null)}
          className="flex-1 min-w-0 px-1.5 py-1 border border-slate-200 dark:border-slate-700 rounded bg-white dark:bg-slate-900 text-[11px] cursor-pointer"
        >
          <option value="">Own measurements</option>
          {groups.flatMap(({ figure, charts }) => charts.map((c) => (
            <optgroup key={`${figure}${c.system}`} label={`${figure === 'female' ? 'Women' : 'Men'} ${c.system}`}>
              {c.sizes.map((s) => <option key={s} value={`${figure === 'female' ? 'women' : 'men'} ${s}`} title={c.source}>{s}</option>)}
            </optgroup>
          )))}
        </select>
      </div>
      {m.size && changed.length > 0 && (
        <div className="text-[10px] text-slate-500 dark:text-slate-400">{m.size}, changed: {changed.join(', ')}</div>
      )}
    </div>
  );
}

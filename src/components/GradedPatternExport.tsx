import { useMemo, useState } from 'react';
import { Layers } from 'lucide-react';
import { useStore } from '../store/useStore';
import type { SceneNode } from '../types/scene';
import { withoutMeshData } from '../store/physicsWorkerClient';
import { defaultGradeRange, gradeSizes, sizeChartsFor } from '../utils/cloth/bodyFormSize';
import { exportGradedPattern, gradeForm, gradeStyle } from '../utils/cloth/patternGrading';
import type { GarmentPatternOptions } from '../utils/cloth/patternExport';
import { downloadBlob } from '../utils/downloadBlob';

const fileStem = (s: string) => s.trim().replace(/\s+/g, '_') || 'pattern';

/**
 * The pattern graded across a size range: the same draft cut again on the
 * form at each size, on the modelling workers. Nested on one sheet, or a
 * file per size. Starts on the range MCP's `sizes: true` grades.
 */
export function GradedPatternExport({ nodes, title, options, disabled }: { nodes: SceneNode[]; title: string; options: GarmentPatternOptions; disabled?: boolean }) {
  const sceneGraph = useStore((s) => s.sceneGraph);
  const form = useMemo(() => gradeForm(nodes, sceneGraph.nodes), [nodes, sceneGraph.nodes]);
  const figure = form?.figure ?? 'female';
  const charts = useMemo(() => sizeChartsFor(figure), [figure]);
  const start = useMemo(() => defaultGradeRange({ figure, size: form?.size }), [figure, form?.size]);
  const [range, setRange] = useState<{ from: string; to: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const r = range && charts.some((c) => c.sizes.includes(range.from)) ? range : start;
  const chart = charts.find((c) => c.sizes.includes(r.from)) ?? charts[0];
  const sizes = useMemo(() => gradeSizes(`${r.from}-${r.to}`, figure), [r.from, r.to, figure]);
  if (!form) return null;

  const run = async (perSize: boolean) => {
    setBusy(true);
    setMessage(`Cutting ${sizes.sizes.length} sizes…`);
    try {
      const res = await exportGradedPattern(nodes, withoutMeshData(useStore.getState().sceneGraph).nodes, sizes.sizes, { ...options, title, fabrics: useStore.getState().sceneGraph.fabrics });
      if (!res.ok) { setMessage(res.error); return; }
      if (perSize) for (const f of res.perSize) downloadBlob(new Blob([f.svg], { type: 'image/svg+xml' }), `${fileStem(title)}_${fileStem(f.size)}.svg`);
      else downloadBlob(new Blob([res.svg], { type: 'image/svg+xml' }), `${fileStem(title)}_graded.svg`);
      setMessage(res.warnings.length ? res.warnings.join('; ') : null);
    } finally {
      setBusy(false);
    }
  };
  const select = (value: string, onChange: (v: string) => void, options: string[], label: string) => (
    <select value={value} onChange={(e) => onChange(e.target.value)} aria-label={label}
      className="px-1.5 py-1 border border-slate-200 dark:border-slate-700 rounded bg-white dark:bg-slate-900 cursor-pointer">
      {options.map((o) => <option key={o} value={o}>{o}</option>)}
    </select>
  );
  const button = 'flex items-center justify-center gap-1.5 flex-1 py-1.5 px-2 border border-slate-200 dark:border-slate-700 rounded-lg text-[11px] font-semibold text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed';
  return (
    <div className="flex flex-col gap-1.5 pt-1 border-t border-slate-200/70 dark:border-slate-800 text-[11px] text-slate-600 dark:text-slate-300">
      <div className="flex items-center gap-1.5 flex-wrap" title="Grade the pattern: the same draft cut again on the form at each size of the range, nested on one sheet or a file per size">
        <Layers className="w-3.5 h-3.5 shrink-0 text-purple-600 dark:text-purple-400" />
        <span className="font-medium shrink-0">Sizes</span>
        {select(chart.system, (sys) => { const c = charts.find((x) => x.system === sys)!; setRange({ from: c.sizes[0], to: c.sizes[c.sizes.length - 1] }); }, charts.map((c) => c.system), 'Size chart')}
        {select(r.from, (from) => setRange({ from, to: r.to }), chart.sizes, 'Smallest size')}
        <span>to</span>
        {select(r.to, (to) => setRange({ from: r.from, to }), chart.sizes, 'Largest size')}
      </div>
      <div className="flex flex-wrap gap-x-2 gap-y-0.5 text-[10px]">
        {sizes.sizes.map((s, i) => (
          <span key={s.name} className="flex items-center gap-1">
            <span className="inline-block w-3" style={{ borderTop: `2px ${gradeStyle(i).dash ? 'dashed' : 'solid'} ${gradeStyle(i).colour}` }} />{s.name}
          </span>
        ))}
      </div>
      <div className="flex items-center gap-1.5">
        <button type="button" disabled={disabled || busy || sizes.sizes.length < 2} onClick={() => run(false)} className={button}
          title="Every size nested on one sheet, each line its own colour and dash, labelled: to trace a size off">
          Graded (SVG)
        </button>
        <button type="button" disabled={disabled || busy || sizes.sizes.length < 2} onClick={() => run(true)} className={button}
          title="One pattern per size, each with its own title block and cut list: to print or cut">
          A file per size
        </button>
      </div>
      {message && <div className="text-[10px] text-slate-500 dark:text-slate-400">{message}</div>}
    </div>
  );
}

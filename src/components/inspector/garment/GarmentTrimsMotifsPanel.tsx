import { SettledColorInput } from '../../SettledInputs';
import type { GarmentDraft, GarmentTrim, TrimKind } from '../../../types/cloth';
import { TRIM_KINDS } from '../../../utils/cloth/clothValidate';
import type { GarmentSettings } from '../../../utils/cloth/garments';
import { FieldSlider } from './garmentUi';
import { hex, labelCls, removeCls, rgbaOf, selectCls, smallButtonCls } from './garmentStyle';

const TRIM_LABELS: Record<TrimKind, string> = {
  piping: 'Piping',
  stud: 'Stud',
  spike: 'Spike',
  safetyPin: 'Safety pin',
  stitch: 'Topstitch',
  rhinestone: 'Rhinestone',
  sequin: 'Sequin',
  pearl: 'Pearl',
  eyelet: 'Eyelet',
  pompom: 'Pompom',
  tassel: 'Tassel',
  ribbon: 'Ribbon',
  bead: 'Bead',
  button: 'Button',
  buttonhole: 'Buttonhole',
  zipper: 'Zipper',
  buckle: 'Buckle',
  hook: 'Hook',
};

const CONTINUOUS_TRIMS = new Set<TrimKind>(['piping', 'zipper', 'stitch', 'ribbon']);
const TRIM_LINES = ['neckline', 'hem', 'cuff', 'opening', 'waist', 'top', 'end', 'side'] as const;

/**
 * Authoring controls for non-fabric hardware & decorative `draft.trims` (studs,
 * spikes, safety pins, buttons, zippers, piping, pearls, sequins). Fabric
 * appliqués/motifs are ordinary cloth pieces managed in Pattern pieces.
 */
export function GarmentTrimsMotifsPanel({ draft, s, setDraft }: {
  draft: GarmentDraft;
  s: GarmentSettings & GarmentDraft;
  setDraft: (d: GarmentDraft, settle?: boolean) => void;
}) {
  const trims = draft.trims ?? s.trims ?? [];

  const setTrims = (next: GarmentTrim[], settle = false) =>
    setDraft({ ...draft, trims: next.length ? next : [] }, settle);
  const patchTrim = (i: number, p: Partial<GarmentTrim>, settle = true) =>
    setTrims(trims.map((t, j) => (j === i ? { ...t, ...p } : t)), settle);
  const addTrim = () => {
    const defaultLine = s.over ? 'top' : s.top === 'neck' ? 'neckline' : 'hem';
    setTrims([...trims, { kind: 'piping', along: defaultLine, size: 0.004 }]);
  };

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-col gap-1.5">
        <div className="flex items-center justify-between">
          <span className={labelCls}>Trims</span>
          <button type="button" className={smallButtonCls} onClick={addTrim} title="Add piping, studs, spikes, safety pins, stitching, rhinestones, sequins, pearls, beads or hardware">
            Add trim
          </button>
        </div>
        <datalist id="garment-trim-lines">
          {TRIM_LINES.map((l) => <option key={l} value={l} />)}
        </datalist>
        {trims.map((t, i) => {
          const mode = t.scatter ? 'scatter' : t.at && !t.along ? 'point' : 'line';
          const scatterOn = typeof t.scatter?.on === 'string' ? t.scatter.on : Array.isArray(t.scatter?.on) ? t.scatter.on.join(', ') : '';
          return (
            <div key={i} className="flex flex-col gap-1.5 p-2 rounded-md bg-white/60 dark:bg-slate-800/40 border border-slate-200/70 dark:border-slate-700/70">
              <div className="grid grid-cols-[1fr_auto_auto_auto] gap-1.5 items-center">
                <select
                  className={selectCls}
                  value={t.kind}
                  title="Hardware or trim kind"
                  onChange={(e) => patchTrim(i, { kind: e.target.value as TrimKind }, false)}
                >
                  {TRIM_KINDS.map((k) => <option key={k} value={k}>{TRIM_LABELS[k]}</option>)}
                </select>
                <select
                  className={selectCls}
                  value={mode}
                  title="Place along a line or scatter over panel area"
                  onChange={(e) => {
                    const nextMode = e.target.value;
                    if (nextMode === 'scatter') {
                      patchTrim(i, { along: undefined, at: undefined, scatter: t.scatter ?? { on: s.over ? undefined : 'front', count: 24 } }, false);
                    } else if (nextMode === 'line') {
                      patchTrim(i, { scatter: undefined, at: undefined, along: t.along ?? (s.over ? 'top' : 'neckline') }, false);
                    }
                  }}
                >
                  <option value="line">Along line</option>
                  <option value="scatter">Scatter</option>
                  {mode === 'point' && <option value="point">At point</option>}
                </select>
                <SettledColorInput
                  value={hex(t.rgba ?? [0.9, 0.85, 0.7, 1])}
                  title="Trim colour"
                  onChange={(c) => patchTrim(i, { rgba: rgbaOf(c, t.rgba?.[3] ?? 1) }, true)}
                  className="w-7 h-6 border border-slate-200 dark:border-slate-700 rounded cursor-pointer bg-white dark:bg-slate-900"
                />
                <button type="button" className={removeCls} title="Remove trim" onClick={() => setTrims(trims.filter((_, j) => j !== i))}>×</button>
              </div>
              {mode === 'line' && (
                <div className="grid grid-cols-[auto_1fr] gap-1.5 items-center">
                  <span className={labelCls}>Along</span>
                  <input
                    className={selectCls}
                    list="garment-trim-lines"
                    value={t.along ?? ''}
                    onChange={(e) => patchTrim(i, { along: e.target.value }, false)}
                  />
                </div>
              )}
              {mode === 'scatter' && (
                <>
                  <div className="grid grid-cols-[auto_1fr] gap-1.5 items-center">
                    <span className={labelCls}>On panel</span>
                    <input
                      className={selectCls}
                      placeholder="all panels"
                      value={scatterOn}
                      onChange={(e) => {
                        const raw = e.target.value.trim();
                        patchTrim(i, { scatter: { ...t.scatter, on: raw || undefined } }, false);
                      }}
                    />
                  </div>
                  <FieldSlider title="Scatter count" tip="Target number of scattered trims across the panel area"
                    value={t.scatter?.count ?? 24} min={1} max={200} step={1} unit="" scale={1}
                    onChange={(v) => patchTrim(i, { scatter: { ...t.scatter, count: Math.max(1, Math.round(v)) } })} />
                </>
              )}
              <div className="grid grid-cols-2 gap-1.5">
                <FieldSlider title="Size" tip="Trim width/diameter" value={t.size ?? 0.006} min={0.001} max={0.06} step={0.001}
                  onChange={(v) => patchTrim(i, { size: v })} />
                {mode === 'line' && (!CONTINUOUS_TRIMS.has(t.kind) || t.spacing !== undefined) && (
                  <FieldSlider title="Spacing" tip="Distance between adjacent trims along the line" value={t.spacing ?? 0.03} min={0.005} max={0.25} step={0.002}
                    onChange={(v) => patchTrim(i, { spacing: v })} />
                )}
                {(t.kind === 'spike' || t.kind === 'stud' || t.height !== undefined) && (
                  <FieldSlider title="Height" tip="Height standing out along the surface normal" value={t.height ?? (t.kind === 'spike' ? (t.size ?? 0.012) * 2.8 : (t.size ?? 0.008) * 0.55)} min={0.002} max={0.12} step={0.002}
                    onChange={(v) => patchTrim(i, { height: v })} />
                )}
              </div>
            </div>
          );
        })}
      </div>
      {!!draft.motifs?.length && (
        <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400" title="Detach individual motif pieces in Pattern pieces to reshape or re-fabric them">
          <span>Appliqué pieces ({draft.motifs.length})</span>
          <button type="button" className="text-[11px] text-rose-500 hover:underline cursor-pointer" onClick={() => setDraft({ ...draft, motifs: undefined })}>Clear</button>
        </div>
      )}
    </div>
  );
}

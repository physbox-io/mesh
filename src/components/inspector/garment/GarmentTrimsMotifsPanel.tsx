import { SettledColorInput } from '../../SettledInputs';
import type { GarmentDraft, GarmentMotif, GarmentTrim, MotifKind, TrimKind } from '../../../types/cloth';
import { MOTIF_KINDS, TRIM_KINDS } from '../../../utils/cloth/clothValidate';
import type { GarmentSettings } from '../../../utils/cloth/garments';
import { Check, FieldSlider } from './garmentUi';
import { hex, labelCls, removeCls, rgbaOf, selectCls, smallButtonCls } from './garmentStyle';

const TRIM_LABELS: Record<TrimKind, string> = {
  piping: 'Piping',
  stud: 'Stud',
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

const MOTIF_LABELS: Record<MotifKind, string> = {
  star: 'Star',
  crest: 'Crest',
  heart: 'Heart',
  flower: 'Flower',
  badge: 'Badge',
  patch: 'Patch',
  diamond: 'Diamond',
  circle: 'Circle',
};

const CONTINUOUS_TRIMS = new Set<TrimKind>(['piping', 'zipper', 'stitch', 'ribbon']);
const TRIM_LINES = ['neckline', 'hem', 'cuff', 'opening', 'waist', 'top', 'end', 'side'] as const;

/**
 * Authoring controls for decorative & hardware `draft.trims` (along a line or
 * scattered across panels) and placed appliqué `draft.motifs`.
 */
export function GarmentTrimsMotifsPanel({ draft, s, setDraft }: {
  draft: GarmentDraft;
  s: GarmentSettings & GarmentDraft;
  setDraft: (d: GarmentDraft, settle?: boolean) => void;
}) {
  const trims = draft.trims ?? s.trims ?? [];
  const motifs = draft.motifs ?? [];

  const setTrims = (next: GarmentTrim[], settle = false) =>
    setDraft({ ...draft, trims: next.length ? next : [] }, settle);
  const patchTrim = (i: number, p: Partial<GarmentTrim>, settle = true) =>
    setTrims(trims.map((t, j) => (j === i ? { ...t, ...p } : t)), settle);
  const addTrim = () => {
    const defaultLine = s.over ? 'top' : s.top === 'neck' ? 'neckline' : 'hem';
    setTrims([...trims, { kind: 'piping', along: defaultLine, size: 0.004 }]);
  };

  const setMotifs = (next: GarmentMotif[], settle = false) =>
    setDraft({ ...draft, motifs: next.length ? next : undefined }, settle);
  const patchMotif = (i: number, p: Partial<GarmentMotif>, settle = true) =>
    setMotifs(motifs.map((m, j) => (j === i ? { ...m, ...p } : m)), settle);
  const addMotif = () =>
    setMotifs([
      ...motifs,
      {
        kind: 'star',
        on: s.over ? undefined : 'front',
        at: s.over ? { limb: s.over, along: 0.5, face: [0, -1, 0] } : { z: 'bust', dz: 0, x: 0.07 },
        size: 0.055,
        raised: 0.002,
        rgba: [0.92, 0.78, 0.25, 1],
      },
    ]);

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-col gap-1.5">
        <div className="flex items-center justify-between">
          <span className={labelCls}>Trims</span>
          <button type="button" className={smallButtonCls} onClick={addTrim} title="Add piping, studs, stitching, rhinestones, sequins, pearls, beads or hardware">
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
                  title="Trim kind"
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
              </div>
            </div>
          );
        })}
      </div>

      <div className="flex flex-col gap-1.5">
        <div className="flex items-center justify-between">
          <span className={labelCls}>Motifs</span>
          <button type="button" className={smallButtonCls} onClick={addMotif} title="Add an appliqué motif sewn onto a panel">
            Add motif
          </button>
        </div>
        {motifs.map((m, i) => (
          <div key={i} className="flex flex-col gap-1.5 p-2 rounded-md bg-white/60 dark:bg-slate-800/40 border border-slate-200/70 dark:border-slate-700/70">
            <div className="grid grid-cols-[1fr_1fr_auto_auto] gap-1.5 items-center">
              <select
                className={selectCls}
                value={m.kind ?? 'star'}
                title="Motif silhouette shape"
                onChange={(e) => patchMotif(i, { kind: e.target.value as MotifKind }, false)}
              >
                {MOTIF_KINDS.map((k) => <option key={k} value={k}>{MOTIF_LABELS[k]}</option>)}
              </select>
              <input
                className={selectCls}
                placeholder="front"
                value={m.on ?? ''}
                title="Panel name to restrict placement (e.g. front, back, sleeveL)"
                onChange={(e) => patchMotif(i, { on: e.target.value.trim() || undefined }, false)}
              />
              <SettledColorInput
                value={hex(m.rgba ?? [0.92, 0.78, 0.25, 1])}
                title="Motif colour"
                onChange={(c) => patchMotif(i, { rgba: rgbaOf(c, m.rgba?.[3] ?? 1) }, true)}
                className="w-7 h-6 border border-slate-200 dark:border-slate-700 rounded cursor-pointer bg-white dark:bg-slate-900"
              />
              <button type="button" className={removeCls} title="Remove motif" onClick={() => setMotifs(motifs.filter((_, j) => j !== i))}>×</button>
            </div>
            <div className="grid grid-cols-2 gap-1.5">
              <FieldSlider title="Size" tip="Across the motif" value={m.size ?? 0.06} min={0.01} max={0.3} step={0.005}
                onChange={(v) => patchMotif(i, { size: v })} />
              <FieldSlider title="Raised" tip="Outward puffed relief height at the motif centre (0 = flat appliqué)" value={m.raised ?? 0} min={0} max={0.03} step={0.001}
                onChange={(v) => patchMotif(i, { raised: v })} />
            </div>
            <Check label="Pair, left and right" tip="Mirror across the body's centre" checked={!!m.mirror}
              onChange={(v) => patchMotif(i, { mirror: v || undefined }, false)} />
          </div>
        ))}
      </div>
    </div>
  );
}

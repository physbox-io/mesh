import { SettledColorInput } from '../../SettledInputs';
import type { GarmentCord, GarmentDraft, GarmentStrap } from '../../../types/cloth';
import { CORD_KINDS, STRAP_OVERS } from '../../../utils/cloth/clothValidate';
import type { GarmentSettings } from '../../../utils/cloth/garments';
import { FabricSelect } from './FabricSelect';
import { Check, FieldSlider } from './garmentUi';
import { hex, labelCls, removeCls, rgbaOf, selectCls, smallButtonCls } from './garmentStyle';

const CORD_LABELS: Record<GarmentCord['kind'], string> = {
  tie: 'Tie',
  drawstring: 'Drawstring',
  lacing: 'Lacing',
};
const OVER_LABELS: Record<(typeof STRAP_OVERS)[number], string> = {
  shoulder: 'Over shoulder',
  neck: 'Halter (neck)',
  back: 'Cross-back',
  direct: 'Direct',
};
const CORD_LINES = ['waist', 'opening', 'neckline', 'hem', 'top', 'cuff', 'hoodFace'] as const;

/**
 * Authoring controls for `draft.straps` and `draft.cords` (replacing the old
 * Clear-only readouts in GarmentDetails).
 */
export function GarmentStrapsCordsPanel({ draft, s, setDraft }: {
  draft: GarmentDraft;
  s: GarmentSettings & GarmentDraft;
  setDraft: (d: GarmentDraft, settle?: boolean) => void;
}) {
  const straps = draft.straps ?? [];
  const cords = draft.cords ?? [];

  const setStraps = (next: GarmentStrap[], settle = false) =>
    setDraft({ ...draft, straps: next.length ? next : undefined }, settle);
  const patchStrap = (i: number, p: Partial<GarmentStrap>, settle = true) =>
    setStraps(straps.map((st, j) => (j === i ? { ...st, ...p } : st)), settle);
  const addStrap = () => {
    const taken = new Set(straps.map((st) => st.name));
    let n = straps.length + 1;
    while (taken.has(`strap${n}`)) n++;
    setStraps([
      ...straps,
      {
        name: `strap${n}`,
        from: { z: 'bust', dz: 0.04, x: 0.085 },
        to: { z: 'bust', dz: 0.04, x: 0.085, back: true },
        width: 0.02,
        over: 'shoulder',
        mirror: true,
      },
    ]);
  };

  const setCords = (next: GarmentCord[], settle = false) =>
    setDraft({ ...draft, cords: next.length ? next : undefined }, settle);
  const patchCord = (i: number, p: Partial<GarmentCord>, settle = true) =>
    setCords(cords.map((cd, j) => (j === i ? { ...cd, ...p } : cd)), settle);
  const addCord = () => {
    const taken = new Set(cords.map((cd) => cd.name));
    let n = cords.length + 1;
    while (taken.has(`cord${n}`)) n++;
    setCords([
      ...cords,
      {
        name: `cord${n}`,
        kind: 'drawstring',
        along: s.over ? 'top' : s.opening ? 'opening' : 'waist',
        pull: 0.35,
        bow: true,
        tail: 0.12,
      },
    ]);
  };

  return (
    <div className="flex flex-col gap-2">
      {!s.over && (
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between">
            <span className={labelCls}>Straps</span>
            <button type="button" className={smallButtonCls} onClick={addStrap} title="Add shoulder, halter, cross-back or direct straps">
              Add strap
            </button>
          </div>
          {straps.map((st, i) => {
            const overVal = typeof st.over === 'string' ? st.over : st.over ? 'custom' : 'shoulder';
            return (
              <div key={i} className="flex flex-col gap-1.5 p-2 rounded-md bg-white/60 dark:bg-slate-800/40 border border-slate-200/70 dark:border-slate-700/70">
                <div className="grid grid-cols-[1fr_1fr_auto] gap-1.5 items-center">
                  <input
                    className={selectCls}
                    value={st.name ?? `strap${i + 1}`}
                    title="Strap piece name"
                    onChange={(e) => patchStrap(i, { name: e.target.value || undefined }, false)}
                  />
                  <select
                    className={selectCls}
                    value={overVal}
                    title="How the strap routes over the body"
                    onChange={(e) => {
                      if (e.target.value !== 'custom') patchStrap(i, { over: e.target.value as (typeof STRAP_OVERS)[number] }, false);
                    }}
                  >
                    {STRAP_OVERS.map((o) => <option key={o} value={o}>{OVER_LABELS[o]}</option>)}
                    {overVal === 'custom' && <option value="custom">Custom route</option>}
                  </select>
                  <button type="button" className={removeCls} title="Remove strap" onClick={() => setStraps(straps.filter((_, j) => j !== i))}>×</button>
                </div>
                <FieldSlider title="Width" tip="Strap width" value={st.width ?? 0.02} min={0.005} max={0.12} step={0.002}
                  onChange={(v) => patchStrap(i, { width: v })} />
                <div className="grid grid-cols-[auto_1fr_auto] gap-1.5 items-center">
                  <Check label="Pair" tip="Mirror across the body's centre (left and right pair)" checked={!!st.mirror}
                    onChange={(v) => patchStrap(i, { mirror: v || undefined }, false)} />
                  <FabricSelect className={selectCls} value={st.material ?? ''} inherit="Garment's" title="Strap fabric"
                    onChange={(m) => patchStrap(i, { material: m || undefined }, false)} />
                  <SettledColorInput value={hex(st.rgba ?? s.rgba)} title="Strap colour"
                    onChange={(c) => patchStrap(i, { rgba: rgbaOf(c, st.rgba?.[3] ?? 1) }, true)}
                    className="w-7 h-6 border border-slate-200 dark:border-slate-700 rounded cursor-pointer bg-white dark:bg-slate-900" />
                </div>
              </div>
            );
          })}
        </div>
      )}

      <div className="flex flex-col gap-1.5">
        <div className="flex items-center justify-between">
          <span className={labelCls}>Cords</span>
          <button type="button" className={smallButtonCls} onClick={addCord} title="Add a tie, drawstring or criss-cross lacing cord">
            Add cord
          </button>
        </div>
        <datalist id="garment-cord-lines">
          {CORD_LINES.map((l) => <option key={l} value={l} />)}
        </datalist>
        {cords.map((cd, i) => (
          <div key={i} className="flex flex-col gap-1.5 p-2 rounded-md bg-white/60 dark:bg-slate-800/40 border border-slate-200/70 dark:border-slate-700/70">
            <div className="grid grid-cols-[1fr_1fr_auto_auto] gap-1.5 items-center">
              <select
                className={selectCls}
                value={cd.kind}
                title="Cord kind: tie, drawstring casing, or lacing across an opening"
                onChange={(e) => {
                  const kind = e.target.value as GarmentCord['kind'];
                  const fallbackLine = kind === 'lacing' ? 'opening' : s.over ? 'top' : 'waist';
                  patchCord(i, {
                    kind,
                    along: cd.along || (kind !== 'tie' || !cd.from ? fallbackLine : undefined),
                  }, false);
                }}
              >
                {CORD_KINDS.map((k) => <option key={k} value={k}>{CORD_LABELS[k]}</option>)}
              </select>
              <input
                className={selectCls}
                list="garment-cord-lines"
                value={cd.along ?? ''}
                placeholder={cd.kind === 'tie' ? 'at point' : 'waist'}
                title="Garment line the cord runs along"
                onChange={(e) => {
                  const val = e.target.value.trim();
                  if (val) patchCord(i, { along: val }, false);
                  else if (cd.kind === 'tie') patchCord(i, { along: undefined, from: cd.from ?? { z: 'waist', x: 0 } }, false);
                }}
              />
              <SettledColorInput
                value={hex(cd.rgba ?? [0.88, 0.84, 0.76, 1])}
                title="Cord colour"
                onChange={(c) => patchCord(i, { rgba: rgbaOf(c, cd.rgba?.[3] ?? 1) }, true)}
                className="w-7 h-6 border border-slate-200 dark:border-slate-700 rounded cursor-pointer bg-white dark:bg-slate-900"
              />
              <button type="button" className={removeCls} title="Remove cord" onClick={() => setCords(cords.filter((_, j) => j !== i))}>×</button>
            </div>
            {(cd.kind === 'drawstring' || cd.kind === 'lacing') && (
              <FieldSlider title="Pull" tip="How tightly the drawstring or lacing gathers the opening/casing" value={cd.pull ?? 0.5} min={0} max={1} step={0.02} unit="%" scale={100}
                onChange={(v) => patchCord(i, { pull: v })} />
            )}
            {cd.kind === 'lacing' && (
              <FieldSlider title="Eyelet pairs" tip="Number of criss-cross eyelet pairs along the opening" value={cd.pairs ?? 5} min={1} max={14} step={1} unit="" scale={1}
                onChange={(v) => patchCord(i, { pairs: Math.max(1, Math.round(v)) })} />
            )}
            <div className="grid grid-cols-[1fr_auto] gap-2 items-center">
              <FieldSlider title="Tail" tip="Hanging tail length" value={cd.tail ?? 0.12} min={0} max={0.5} step={0.01}
                onChange={(v) => patchCord(i, { tail: v })} />
              <Check label="Bow" tip="Tie a two-loop bow at the exit/anchor" checked={!!cd.bow}
                onChange={(v) => patchCord(i, { bow: v || undefined }, false)} />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

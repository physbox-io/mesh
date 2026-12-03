import { SettledColorInput } from '../../SettledInputs';
import type { GarmentDraft, GarmentPocket } from '../../../types/cloth';
import type { GarmentSettings } from '../../../utils/cloth/garments';
import { FieldSlider } from './garmentUi';
import { hex, labelCls, removeCls, rgbaOf, selectCls, smallButtonCls } from './garmentStyle';

const COMMON_PANELS = ['front', 'frontL', 'frontR', 'back', 'backL', 'backR', 'sleeve', 'sleeveL', 'sleeveR'] as const;

/**
 * Non-destructive patch pockets editor (`draft.pockets`): preserves individual
 * panel pockets (such as a single `frontL` chest pocket) with per-pocket panel,
 * width, height, flat UV position and colour controls.
 */
export function GarmentPocketsPanel({ draft, s, setDraft }: {
  draft: GarmentDraft;
  s: GarmentSettings & GarmentDraft;
  setDraft: (d: GarmentDraft, settle?: boolean) => void;
}) {
  const list = draft.pockets ?? [];
  const setList = (next: GarmentPocket[], settle = false) =>
    setDraft({ ...draft, pockets: next.length ? next : undefined }, settle);
  const patch = (i: number, p: Partial<GarmentPocket>, settle = true) =>
    setList(list.map((pk, j) => (j === i ? { ...pk, ...p } : pk)), settle);
  const addPocket = () =>
    setList([...list, { panel: 'front', at: [0.6, s.legs ? 0.82 : 0.3], width: 0.11, height: 0.12 }]);

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between">
        <span className={labelCls}>Pockets</span>
        <button type="button" className={smallButtonCls} onClick={addPocket} title="Add a patch pocket sewn onto a panel">
          Add pocket
        </button>
      </div>
      <datalist id="garment-pocket-panels">
        {COMMON_PANELS.map((p) => <option key={p} value={p} />)}
      </datalist>
      {list.map((pk, i) => {
        const at = pk.at ?? [0.5, 0.6];
        return (
          <div key={i} className="flex flex-col gap-1.5 p-2 rounded-md bg-white/60 dark:bg-slate-800/40 border border-slate-200/70 dark:border-slate-700/70">
            <div className="grid grid-cols-[auto_1fr_auto_auto] gap-1.5 items-center">
              <span className={labelCls}>Panel</span>
              <input
                className={selectCls}
                list="garment-pocket-panels"
                value={pk.panel}
                title="Panel name (e.g. front, frontL, back); without L/R places a mirrored pair"
                onChange={(e) => patch(i, { panel: e.target.value }, false)}
              />
              <SettledColorInput
                value={hex(pk.rgba ?? s.rgba)}
                title="Pocket colour"
                onChange={(c) => patch(i, { rgba: rgbaOf(c, pk.rgba?.[3] ?? 1) }, true)}
                className="w-7 h-6 border border-slate-200 dark:border-slate-700 rounded cursor-pointer bg-white dark:bg-slate-900"
              />
              <button type="button" className={removeCls} title="Remove pocket" onClick={() => setList(list.filter((_, j) => j !== i))}>×</button>
            </div>
            <div className="grid grid-cols-2 gap-1.5">
              <FieldSlider title="Width" tip="Pocket width across" value={pk.width ?? 0.11} min={0.03} max={0.45} step={0.005} onChange={(v) => patch(i, { width: v })} />
              <FieldSlider title="Height" tip="Pocket height" value={pk.height ?? 0.12} min={0.03} max={0.45} step={0.005} onChange={(v) => patch(i, { height: v })} />
            </div>
            <div className="grid grid-cols-2 gap-1.5">
              <FieldSlider title="Across" tip="Horizontal position across the flat panel" value={at[0]} min={0.05} max={0.95} step={0.01} unit="%" scale={100}
                onChange={(v) => patch(i, { at: [v, at[1]] })} />
              <FieldSlider title="Up" tip="Vertical position up the flat panel" value={at[1]} min={0.05} max={0.95} step={0.01} unit="%" scale={100}
                onChange={(v) => patch(i, { at: [at[0], v] })} />
            </div>
          </div>
        );
      })}
    </div>
  );
}

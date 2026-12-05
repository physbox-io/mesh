// Pieces let into slits (GarmentDraft.inserts), as MCP writes them: each
// cut flat to its outline, its slit along a garment line; and whether the
// garment gets its own where it needs one (a woven cut-on sleeve's gussets).

import { SettledColorInput } from '../../SettledInputs';
import type { GarmentDraft, GarmentInsert } from '../../../types/cloth';
import { diamondOutline, godetOutline } from '../../../utils/cloth/garmentInserts';
import { FabricSelect } from './FabricSelect';
import { Check, FieldSlider, Heading } from './garmentUi';
import { hex, labelCls, removeCls, rgbaOf, selectCls, smallButtonCls } from './garmentStyle';
import { buildDiamond, isDiamond, isGodet } from './insertShapes';

export function GarmentInsertsPanel({ draft, setDraft, planInserts = [], onDetach, problem }: {
  draft: GarmentDraft; setDraft: (d: GarmentDraft, settle?: boolean) => void;
  /** The inserts the plan gives itself, by name, and how to make them the draft's own. */
  planInserts?: string[]; onDetach?: (which: string) => void; problem?: string | null;
}) {
  const own = Array.isArray(draft.inserts) ? draft.inserts : [];
  const setOwn = (list: GarmentInsert[], settle = false) => setDraft({ ...draft, inserts: list.length ? list : undefined }, settle);
  const patch = (i: number, p: Partial<GarmentInsert>, settle = true) => setOwn(own.map((d, j) => (j === i ? { ...d, ...p } : d)), settle);
  const add = (kind: 'gusset' | 'godet') => {
    const taken = new Set(own.map((d) => d.name));
    let n = own.length + 1;
    while (taken.has(`${kind}${n}`)) n++;
    setOwn([...own, kind === 'gusset'
      ? { name: `${kind}${n}`, along: 'side', at: 0.5, outline: diamondOutline(0.12, 0.1) }
      : { name: `${kind}${n}`, along: 'side', at: 1, outline: godetOutline(0.25, 0.2), ends: [0, 2] }]);
  };
  return (
    <div className="flex flex-col gap-2 pt-1 border-t border-slate-200/70 dark:border-slate-700/70">
      <Heading>Inserts</Heading>
      <Check label="Gussets where needed"
        tip={own.length ? 'Controlled by the custom inserts listed below; remove custom inserts to toggle automatic gussets.' : "The garment's own inserts where its cut and fabric need them (a woven cut-on sleeve's underarm gusset); off, none. Kept alongside inserts of your own."}
        checked={draft.inserts !== false} disabled={own.length > 0} onChange={(v) => { if (!own.length) setDraft({ ...draft, inserts: v ? undefined : false }); }} />
      {own.map((ins, i) => (
        <InsertRow key={i} ins={ins} fallbackRgba={draft.rgba ?? [0.5, 0.5, 0.5, 1]}
          onPatch={(p, settle) => patch(i, p, settle)} onRemove={() => setOwn(own.filter((_, j) => j !== i))} />
      ))}
      <div className="flex gap-1.5">
        <button type="button" className={smallButtonCls} onClick={() => add('gusset')} title="A diamond let into a slit along a line: an underarm or crotch gusset">Add gusset</button>
        <button type="button" className={smallButtonCls} onClick={() => add('godet')} title="A triangle let into a slit up from an edge: a godet in a skirt's seam">Add godet</button>
      </div>
      {planInserts.length > 0 && onDetach && (
        <div className="flex flex-wrap items-center gap-1.5 text-xs text-slate-600 dark:text-slate-300">
          <span title="The inserts the garment gives itself where its cut and fabric need them">The garment&apos;s own: {planInserts.join(', ')}</span>
          <button type="button" className={smallButtonCls} onClick={() => onDetach('inserts')} title="List them here as inserts of your own, each edited like any other; the garment then leaves its own out">Detach to edit</button>
        </div>
      )}
      {problem && <span className="text-xs text-red-600 dark:text-red-400">{problem}</span>}
    </div>
  );
}

function InsertRow({ ins, fallbackRgba, onPatch, onRemove }: {
  ins: GarmentInsert; fallbackRgba: number[];
  onPatch: (p: Partial<GarmentInsert>, settle?: boolean) => void; onRemove: () => void;
}) {
  const dia = isDiamond(ins);
  const god = isGodet(ins);
  return (
    <div className="flex flex-col gap-1.5 p-2 rounded-md bg-white/60 dark:bg-slate-800/40 border border-slate-200/70 dark:border-slate-700/70">
      <div className="flex items-center gap-1.5">
        <input className={`${selectCls} flex-1`} value={ins.name} title="Its name: its piece's, and its slit's edge" onChange={(e) => onPatch({ name: e.target.value }, false)} />
        <button type="button" className={removeCls} title="Remove this insert" onClick={onRemove}>×</button>
      </div>
      <label className="flex flex-col gap-1" title="The garment line its slit runs along: a seam (side), an edge, a drawn curve; without its L or R, each side">
        <span className={labelCls}>Slit along</span>
        <input className={selectCls} value={ins.along} onChange={(e) => onPatch({ along: e.target.value }, false)} />
      </label>
      {ins.near
        ? (
          <div className="flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-300">
            <span title="Its middle at the point of the line nearest a point on the form">At a point</span>
            <button type="button" className={smallButtonCls} onClick={() => onPatch({ near: undefined, at: 0.5 })} title="Place it by how far along the line, on each side">Place along the line</button>
          </div>
        )
        : <FieldSlider title="Along the line" tip="Where its middle is, along each run of the line (100% at the hem/end)" value={ins.at ?? 0.5} min={0} max={1} step={0.01} unit="%" scale={100} onChange={(v) => onPatch({ at: v })} />}
      {dia ? (
        <>
          <FieldSlider title="Length" tip="Along its slit" value={dia.length} min={0.03} max={0.6} step={0.005} onChange={(v) => onPatch({ outline: buildDiamond(v, dia.width, dia.centred) })} />
          <FieldSlider title="Width" tip="Across, corner to corner" value={dia.width} min={0.02} max={0.4} step={0.005} onChange={(v) => onPatch({ outline: buildDiamond(dia.length, v, dia.centred) })} />
        </>
      ) : god ? (
        <>
          <FieldSlider title="Length" tip="Slit depth up from the hem/edge" value={god.length} min={0.03} max={0.8} step={0.005}
            onChange={(v) => onPatch({ outline: godetOutline(v, god.width, god.curve), ends: Math.abs(god.curve) > 1e-6 ? [0, 3] : [0, 2] })} />
          <FieldSlider title="Width" tip="Flare width across the godet's free base" value={god.width} min={0.02} max={0.6} step={0.005}
            onChange={(v) => onPatch({ outline: godetOutline(god.length, v, god.curve), ends: Math.abs(god.curve) > 1e-6 ? [0, 3] : [0, 2] })} />
        </>
      ) : (
        <span className="text-xs text-slate-500 dark:text-slate-400">Outline of {ins.outline.length} points, its slit from point {ins.ends?.[0] ?? 0} to {ins.ends?.[1] ?? Math.floor(ins.outline.length / 2)}</span>
      )}
      <div className="grid grid-cols-[auto_1fr_auto] gap-1.5 items-center">
        <span className={labelCls}>Fabric</span>
        <FabricSelect className={selectCls} value={ins.material ?? ''} inherit="Garment's" title="Its fabric; the garment's unless set"
          onChange={(m) => onPatch({ material: m || undefined }, false)} />
        <SettledColorInput value={hex(ins.rgba ?? fallbackRgba)} title="Insert colour"
          onChange={(c) => onPatch({ rgba: rgbaOf(c, ins.rgba?.[3] ?? 1) }, true)} className="w-7 h-6 border border-slate-200 dark:border-slate-700 rounded cursor-pointer bg-white dark:bg-slate-900" />
      </div>
      <FieldSlider title="Grain" tip="Grain angle relative to +v: 0° straight, 45° bias, 90° cross-grain" value={ins.grain ?? 0} min={-90} max={90} step={5} unit="°" scale={1}
        onChange={(v) => onPatch({ grain: v === 0 ? undefined : v })} />
    </div>
  );
}

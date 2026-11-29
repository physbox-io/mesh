import { useRef } from 'react';
import { SettledColorInput } from '../../SettledInputs';
import type { SceneNode } from '../../../types/scene';
import type { ClothMaterialName, GarmentLining } from '../../../types/cloth';
import { CLOTH_MATERIALS } from '../../../utils/cloth/clothMesh';
import { isFaced, liningStart } from '../../../utils/cloth/garmentLining';
import { garmentSettings, LINING_DEFAULTS, liningSettings } from '../../../utils/cloth/garments';
import { FABRICS } from '../garmentFields';
import { Check, FieldSlider, Heading } from './garmentUi';
import { cardCls, hex, labelCls, rgbaOf, selectCls, smallButtonCls } from './garmentStyle';
import { useClothPieces, useGarmentWriters } from './useGarmentDraft';

/**
 * The garment's lining (GarmentDraft.lining, as MCP writes it): drafted from
 * its panels less the facings, sewn inside it at the facings and the turn-ups
 * of its hem and cuffs. Its fabric and colour, the facings' width and which
 * lines they run along, the turn-up, the jump pleat and its ease.
 */
export function GarmentLiningCard({ node }: { node: SceneNode }) {
  const { setDraft } = useGarmentWriters(node);
  const pieces = useClothPieces(node);
  const fileRef = useRef<HTMLInputElement>(null);
  const draft = node.cloth?.garment;
  if (!draft) return null;
  const given: GarmentLining | null = draft.lining ? (draft.lining === true ? {} : draft.lining) : null;
  const s = liningSettings(draft);
  const write = (next: GarmentLining | null, settle = false) => {
    if (!next) { setDraft({ ...draft, lining: undefined }); return; }
    const kept = Object.fromEntries(Object.entries(next).filter(([, v]) => v != null)) as GarmentLining;
    setDraft({ ...draft, lining: Object.keys(kept).length ? kept : true }, settle);
  };
  const set = (patch: Partial<GarmentLining>, settle = false) => write({ ...given, ...patch }, settle);
  const t = (node.cloth?.materialOverrides?.thickness ?? CLOTH_MATERIALS[garmentSettings(draft).material]?.thickness ?? 0.001);
  const defaultEase = 2 * Math.PI * liningStart(t);
  // The garment's open edges as last built (its panels', not the lining's): each faced or turned up.
  const lines = new Map<string, boolean>();
  for (const p of pieces) if (!p.role) for (const e of p.flat?.edges ?? []) {
    if (!e.line || (e.sewn && !e.turnUp && !(e.to ?? []).some((n) => /^(facing|lining)_/.test(n)))) continue;
    lines.set(e.line, (lines.get(e.line) ?? false) || !!e.open);
  }
  const faced = (line: string) => isFaced(line, lines.get(line) ?? false, s?.faced);
  const toggleFaced = (line: string, on: boolean) => {
    const now = [...lines.keys()].filter(faced);
    set({ faced: on ? [...new Set([...now, line])] : now.filter((l) => l !== line) });
  };
  return (
    <div className={cardCls}>
      <Heading>Lining</Heading>
      <Check label="Lined" tip="A lining drafted from the garment's pieces, sewn inside it at facings, hem and cuffs" checked={!!s} onChange={(on) => write(on ? {} : null)} />
      {s && (
        <>
          <div className="grid grid-cols-[auto_1fr_auto] gap-1.5 items-center">
            <span className={labelCls}>Fabric</span>
            <select className={selectCls} value={given?.material ?? LINING_DEFAULTS.material} title="The lining's fabric" onChange={(e) => set({ material: e.target.value as ClothMaterialName })}>
              {FABRICS.map((f) => <option key={f.id} value={f.id}>{f.label}</option>)}
            </select>
            <SettledColorInput value={hex(s.rgba)} title="The lining's colour" onChange={(c) => set({ rgba: rgbaOf(c, s.rgba[3] ?? 1) }, true)} className="w-7 h-6 border border-slate-200 dark:border-slate-700 rounded cursor-pointer bg-white dark:bg-slate-900" />
          </div>
          <div className="flex items-center gap-1.5">
            <input ref={fileRef} type="file" accept=".svg,image/svg+xml" className="hidden" onChange={async (e) => {
              const file = e.target.files?.[0];
              e.target.value = '';
              if (file) set({ pattern: { svg: await file.text(), scale: s.pattern?.scale ?? 0.25, tile: s.pattern?.tile ?? true } }, true);
            }} />
            <button type="button" className={smallButtonCls} title="Print an SVG on the lining" onClick={() => fileRef.current?.click()}>{s.pattern ? 'Change lining print' : 'Lining print'}</button>
            {s.pattern && <button type="button" className={smallButtonCls} title="Remove the lining's print" onClick={() => set({ pattern: undefined }, true)}>Plain</button>}
          </div>
          <FieldSlider title="Facing" tip="How wide the facings along the faced lines are, cut in the garment's fabric; 0: none, the lining sewn at the edge" value={s.facing} min={0} max={0.15} step={0.005} onChange={(v) => set({ facing: v })} />
          <FieldSlider title="Turn-up" tip="How far the hem, cuffs and other open edges are turned up, the lining sewn to the turn-up's edge" value={s.turnUp} min={0} max={0.1} step={0.005} onChange={(v) => set({ turnUp: v })} />
          <FieldSlider title="Jump pleat" tip="Lining cut this much longer where it is sewn to a turn-up, a fold that lets the garment move (pattern only)" value={s.jump} min={0} max={0.04} step={0.001} onChange={(v) => set({ jump: v })} />
          <FieldSlider title="Less round" tip="How much less round the body the lining is than the garment; default: what lying just inside it takes" value={s.ease ?? defaultEase} min={0} max={0.08} step={0.001} onChange={(v) => set({ ease: v })} />
          {lines.size > 0 && (
            <div className="flex flex-col gap-1">
              <span className={labelCls}>Faced (the rest turned up)</span>
              <div className="flex flex-wrap gap-x-3 gap-y-1">
                {[...lines.keys()].sort().map((l) => <Check key={l} label={l} tip={`A facing along ${l}; off, it is turned up`} checked={faced(l)} onChange={(on) => toggleFaced(l, on)} />)}
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}

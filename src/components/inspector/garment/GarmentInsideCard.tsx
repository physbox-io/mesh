import { useRef } from 'react';
import { SettledColorInput } from '../../SettledInputs';
import type { SceneNode } from '../../../types/scene';
import type { ClothMaterialName, GarmentFace } from '../../../types/cloth';
import { garmentSettings } from '../../../utils/cloth/garments';
import { FABRICS } from '../garmentFields';
import { Check, Heading } from './garmentUi';
import { cardCls, hex, labelCls, rgbaOf, selectCls, smallButtonCls } from './garmentStyle';
import { useGarmentWriters } from './useGarmentDraft';

/**
 * Two-sided fabric (GarmentDraft.inside, as MCP writes it): the face toward
 * the body in a colour, print or look of its own, seen inside the neck and
 * cuffs, at an open front, on a lapel or cuff turned back. Off, both faces
 * are the garment's.
 */
export function GarmentInsideCard({ node }: { node: SceneNode }) {
  const { setDraft } = useGarmentWriters(node);
  const fileRef = useRef<HTMLInputElement>(null);
  const draft = node.cloth?.garment;
  if (!draft) return null;
  const inside = draft.inside;
  const outside = garmentSettings(draft).rgba;
  const write = (next: GarmentFace | undefined) => {
    const keep = next && (next.rgba || next.pattern || next.material) ? next : undefined;
    // Only how it is drawn: the cloth stays as it has settled.
    setDraft({ ...draft, inside: keep }, true);
  };
  return (
    <div className={cardCls}>
      <Heading>Inside face</Heading>
      <Check label="Two-sided fabric" tip="Its face toward the body drawn in a colour, print or look of its own" checked={!!inside}
        onChange={(on) => write(on ? { rgba: [1 - outside[0], 1 - outside[1], 1 - outside[2], outside[3] ?? 1] } : undefined)} />
      {inside && (
        <div className="grid grid-cols-[auto_1fr_auto] gap-1.5 items-center">
          <span className={labelCls}>Inside</span>
          <select className={selectCls} value={inside.material ?? ''} title="How the inside catches the light; its weight and stretch stay the garment's" onChange={(e) => write({ ...inside, material: (e.target.value || undefined) as ClothMaterialName | undefined })}>
            <option value="">Same look</option>
            {FABRICS.map((f) => <option key={f.id} value={f.id}>{f.label}</option>)}
          </select>
          <SettledColorInput value={hex(inside.rgba ?? outside)} onChange={(c) => write({ ...inside, rgba: rgbaOf(c, outside[3] ?? 1) })} className="w-7 h-6 border border-slate-200 dark:border-slate-700 rounded cursor-pointer bg-white dark:bg-slate-900" title="Inside colour" />
        </div>
      )}
      {inside && (
        <div className="flex items-center gap-1.5">
          <input ref={fileRef} type="file" accept=".svg,image/svg+xml" className="hidden" onChange={async (e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (file) write({ ...inside, pattern: { svg: await file.text(), scale: inside.pattern?.scale ?? 0.25, tile: inside.pattern?.tile ?? true } });
          }} />
          <button type="button" className={smallButtonCls} title="Print an SVG on the inside face" onClick={() => fileRef.current?.click()}>{inside.pattern ? 'Change inside print' : 'Inside print'}</button>
          {inside.pattern && <button type="button" className={smallButtonCls} title="Remove the inside print" onClick={() => write({ ...inside, pattern: undefined })}>Plain</button>}
        </div>
      )}
    </div>
  );
}

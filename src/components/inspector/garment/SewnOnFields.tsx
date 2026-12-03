import { SettledColorInput } from '../../SettledInputs';
import type { SceneNode } from '../../../types/scene';
import type { AttachLip, GarmentAttachment } from '../../../types/cloth';
import type { useClothPieces } from './useGarmentDraft';
import { FabricSelect } from './FabricSelect';
import { Check, FieldSlider } from './garmentUi';
import { hex, labelCls, removeCls, rgbaOf, selectCls } from './garmentStyle';
import { useGarmentWriters } from './useGarmentDraft';

/**
 * A piece sewn on (GarmentDraft.attached[index]): its name, the line it is
 * sewn along (or where it lies, for a piece placed as worn), how much of the
 * line, its fabric and colour, and whether it lies on the garment or rests
 * in the shape it was pressed to. Its outline is drawn in the editor above.
 */
export function SewnOnFields({ node, index, pieces }: { node: SceneNode; index: number; pieces: ReturnType<typeof useClothPieces> }) {
  const { setDraft } = useGarmentWriters(node);
  const draft = node.cloth?.garment;
  const a = draft?.attached?.[index];
  if (!draft || !a) return null;
  const list = draft.attached!;
  const patch = (p: Partial<GarmentAttachment>, settle = false) => setDraft({ ...draft, attached: list.map((x, i) => (i === index ? { ...x, ...p } : x)) }, settle);
  const unset = (k: keyof GarmentAttachment) => { const next = { ...a }; delete next[k]; setDraft({ ...draft, attached: list.map((x, i) => (i === index ? next : x)) }); };
  // The garment's lines, as its panels' edges name them.
  const lines = [...new Set(pieces.filter((p) => !p.flat?.source).flatMap((p) => (p.flat?.edges ?? []).map((e) => e.line).filter((l): l is string => !!l)))].sort();
  const span = a.span ?? [0, 1];
  // Whether its line is an opening (two lips), as its panels' edges say: a name without its L or R takes both.
  const picks = (l: string) => !!a.along && (l === a.along || ((l.endsWith('L') || l.endsWith('R')) && l.slice(0, -1) === a.along));
  const onOpening = pieces.some((p) => !p.flat?.source && (p.flat?.edges ?? []).some((e) => e.open && !!e.line && picks(e.line)));
  return (
    <div className="flex flex-col gap-1.5">
      <div className="grid grid-cols-[auto_1fr] gap-x-2 gap-y-1.5 items-center">
        <span className={labelCls}>Name</span>
        <input className={selectCls} value={a.name} title="Its name: what its fabric, a pull or a join names it by"
          onChange={(e) => {
            const nm = e.target.value;
            if (!nm) return;
            // Joins to it from other pieces follow it to its new name.
            setDraft({ ...draft, attached: list.map((x, i) => (i === index ? { ...x, name: nm } : x.joins?.some((j) => j.with === a.name) ? { ...x, joins: x.joins.map((j) => (j.with === a.name ? { ...j, with: nm } : j)) } : x)) });
          }} />
        <span className={labelCls}>Sewn</span>
        <select className={selectCls} value={a.along ?? ''} title="The garment line its sewn side goes along; a piece placed as worn may be sewn where it lies instead"
          onChange={(e) => (e.target.value ? patch({ along: e.target.value }) : unset('along'))}>
          {a.worn && <option value="">Where it lies</option>}
          {[...new Set([...lines, ...(a.along ? [a.along] : [])])].map((l) => <option key={l} value={l}>along {l}</option>)}
        </select>
        {a.along && (onOpening || a.lip) && (
          <>
            <span className={labelCls}>Lip</span>
            <select className={selectCls} value={a.lip ?? ''} title="Which lip of the opening it is sewn to; by default the one away from its own cloth, so it laps over the opening"
              onChange={(e) => (e.target.value ? patch({ lip: e.target.value as AttachLip }) : unset('lip'))}>
              <option value="">Laps over it</option>
              {(['left', 'right', 'above', 'below', 'front', 'back'] as const).map((l) => <option key={l} value={l}>{l === 'left' || l === 'right' ? `wearer's ${l}` : l}</option>)}
              <option value="both">Both (closes it)</option>
            </select>
          </>
        )}
        <span className={labelCls}>Fabric</span>
        <div className="flex items-center gap-1.5">
          <FabricSelect className={`${selectCls} flex-1`} value={a.material ?? ''} inherit="Garment's" title="Its fabric; the garment's unless set" onChange={(m) => (m ? patch({ material: m }) : unset('material'))} />
          <SettledColorInput value={hex(a.rgba ?? draft.rgba ?? [0.5, 0.5, 0.5, 1])} onChange={(c) => patch({ rgba: rgbaOf(c, a.rgba?.[3] ?? 1) }, true)} className="w-7 h-6 border border-slate-200 dark:border-slate-700 rounded cursor-pointer bg-white dark:bg-slate-900" />
          <button type="button" className={removeCls} title="Take this piece off the garment" onClick={() => setDraft({ ...draft, attached: list.length > 1 ? list.filter((_, i) => i !== index) : undefined })}>×</button>
        </div>
      </div>
      {a.along && !a.worn && (
        <>
          <FieldSlider title="From" tip="Where along the line it starts, as a share of the line" value={span[0]} min={0} max={1} step={0.01} unit="%" scale={100} onChange={(v) => patch({ span: [v, span[1]] }, true)} />
          <FieldSlider title="To" tip="Where along the line it ends; less than From runs on across the line's start" value={span[1]} min={0} max={1} step={0.01} unit="%" scale={100} onChange={(v) => patch({ span: [span[0], v] }, true)} />
        </>
      )}
      {a.along && !a.worn && (
        <Check label="Worn over what it goes round" tip="Starts worn round the part of the body its line goes round (a limb, the head), or straight out from a closed line round none, instead of hanging from it" checked={!!a.fit} onChange={(v) => (v ? patch({ fit: true }) : unset('fit'))} />
      )}
      {a.along && !a.worn && a.fit && (
        <Check label="Pushed back" tip="Put on over what it goes round, then pushed back over its line and let fall before the scene starts (a hood down)" checked={!!a.pushedBack} onChange={(v) => (v ? patch({ pushedBack: true }) : unset('pushedBack'))} />
      )}
      {a.worn && (
        <div className="flex flex-wrap gap-x-3 gap-y-1">
          <Check label="Lies on the garment" tip="Held on the garment where it lies over it: free to lift off, not to slide" checked={!!a.lies} onChange={(v) => (v ? patch({ lies: true }) : unset('lies'))} />
          <Check label="Pressed in shape" tip="Rests in the shape it starts in, not flat: pressed or interfaced" checked={!!a.pressed} onChange={(v) => (v ? patch({ pressed: true }) : unset('pressed'))} />
        </div>
      )}
      <FieldSlider title="Grain" tip="Grain angle relative to +v: 0° straight, 45° bias, 90° cross-grain" value={a.grain ?? 0} min={-90} max={90} step={5} unit="°" scale={1}
        onChange={(v) => (v === 0 ? unset('grain') : patch({ grain: v }, true))} />
      <FieldSlider title="Pre-curve radius" tip="Pre-curved rest cylinder radius (0 = flat; positive curves sides down toward the garment as a cap peak, negative up)" value={a.bend ?? 0} min={-0.5} max={0.5} step={0.005}
        onChange={(v) => (Math.abs(v) < 0.005 ? unset('bend') : patch({ bend: v }, true))} />
    </div>
  );
}

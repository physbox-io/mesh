import type { BodyHeight, FormLimbName, GarmentDart, GarmentDraft, GarmentPoint } from '../../../types/cloth';
import { LIMBS } from '../garmentFields';
import { Check, FieldSlider, Heading } from './garmentUi';
import { labelCls, removeCls, selectCls, smallButtonCls } from './garmentStyle';

const HEIGHTS: BodyHeight[] = ['hps', 'shoulder', 'bust', 'waist', 'hip', 'crotch'];
const DIRECTIONS: { id: string; label: string; v: number[] }[] = [
  { id: 'down', label: 'Down', v: [0, 0, -1] }, { id: 'up', label: 'Up', v: [0, 0, 1] },
  { id: 'side', label: 'To the side', v: [1, 0, 0] }, { id: 'centre', label: 'To the centre', v: [-1, 0, 0] },
];
const LANDMARKS = ['bustPoint', 'shoulderPoint', 'armOrigin'] as const;
const dirId = (v?: number[]) => DIRECTIONS.find((d) => v && d.v.every((c, i) => Math.abs(c - (v[i] ?? 0)) < 1e-9))?.id ?? 'custom';

/**
 * The draft's own darts (GarmentDraft.darts), each where it points from and
 * to, as MCP writes them; and whether the bodice and sleeves get the plan's
 * bust, cap and elbow darts as well.
 */
export function GarmentDartsPanel({ draft, setDraft, planDarts = [], onDetach, problem }: {
  draft: GarmentDraft; setDraft: (d: GarmentDraft, settle?: boolean) => void;
  /** The darts the plan gives itself, by name, and how to make them the draft's own. */
  planDarts?: string[]; onDetach?: (which: string) => void; problem?: string | null;
}) {
  const own = Array.isArray(draft.darts) ? draft.darts : [];
  const setOwn = (list: GarmentDart[], settle = false) => setDraft({ ...draft, darts: list.length ? list : undefined }, settle);
  const patch = (i: number, p: Partial<GarmentDart>, settle = true) => setOwn(own.map((d, j) => (j === i ? { ...d, ...p } : d)), settle);
  const nextName = (base: string) => {
    const taken = new Set(own.map((d) => d.name));
    if (!taken.has(base) && base !== 'dart') return base;
    let n = own.length + 1;
    while (taken.has(`${base}${n}`)) n++;
    return `${base}${n}`;
  };
  const addWaist = () => setOwn([...own, { name: nextName('dart'), apex: { z: 'waist', dz: 0.06, x: 0.09 }, direction: [0, 0, -1], length: 0.12, mirror: true }]);
  const addElbow = () => setOwn([...own, { name: nextName('elbow'), apex: { limb: 'armL', along: 'joint', face: [0, 1, 0] }, round: true, mirror: true }]);
  const addCap = () => setOwn([...own, { name: nextName('cap'), apex: { limb: 'armL', along: 0.18, face: [0, 0, 1] }, direction: [-1, 0, 1], mirror: true }]);
  return (
    <div className="flex flex-col gap-2 pt-1 border-t border-slate-200/70 dark:border-slate-700/70">
      <Heading>Darts</Heading>
      <Check label="Shape bust, cap & elbow"
        tip={own.length ? 'Controlled by the custom darts listed below; remove custom darts to toggle automatic darts.' : 'Automatic bust, sleeve cap and elbow darts where fit and fabric need them; off, none unless custom darts are listed below.'}
        checked={draft.darts !== false} disabled={own.length > 0} onChange={(v) => { if (!own.length) setDraft({ ...draft, darts: v ? undefined : false }); }} />
      {own.map((d, i) => <DartRow key={i} dart={d} onPatch={(p, settle) => patch(i, p, settle)} onRemove={() => setOwn(own.filter((_, j) => j !== i))} />)}
      <div className="flex flex-wrap gap-1.5">
        <button type="button" className={smallButtonCls} onClick={addWaist} title="Add a bodice/waist dart pair">Add dart</button>
        <button type="button" className={smallButtonCls} onClick={addElbow} title="Add a sleeve elbow dart pair round the joint">Add elbow dart</button>
        <button type="button" className={smallButtonCls} onClick={addCap} title="Add a sleeve cap dart pair over the shoulder dome">Add sleeve cap dart</button>
      </div>
      {planDarts.length > 0 && onDetach && (
        <div className="flex flex-wrap items-center gap-1.5 text-xs text-slate-600 dark:text-slate-300">
          <span title="The darts the garment gives itself where its fit and fabric need them">The garment&apos;s own: {planDarts.join(', ')}</span>
          <button type="button" className={smallButtonCls} onClick={() => onDetach('darts')} title="List them here as darts of your own, each edited like any other; the garment then leaves its own out">Detach to edit</button>
        </div>
      )}
      {problem && <span className="text-xs text-red-600 dark:text-red-400">{problem}</span>}
    </div>
  );
}

function DartRow({ dart, onPatch, onRemove }: { dart: GarmentDart; onPatch: (p: Partial<GarmentDart>, settle?: boolean) => void; onRemove: () => void }) {
  const a = dart.apex as GarmentPoint;
  const atHeight = !Array.isArray(a) && 'z' in a ? a : null;
  const atLandmark = !Array.isArray(a) && 'landmark' in a ? a : null;
  const atLimb = !Array.isArray(a) && 'limb' in a ? a : null;
  const dir = dirId(dart.direction);
  return (
    <div className="flex flex-col gap-1.5 p-2 rounded-md bg-white/60 dark:bg-slate-800/40 border border-slate-200/70 dark:border-slate-700/70">
      <div className="flex items-center gap-1.5">
        <input className={`${selectCls} flex-1`} value={dart.name} title="Its name, as a garment line (a trim or rod can run along it)" onChange={(e) => onPatch({ name: e.target.value }, false)} />
        <button type="button" className={removeCls} title="Remove this dart" onClick={onRemove}>×</button>
      </div>
      <div className="grid grid-cols-2 gap-1.5">
        <label className="flex flex-col gap-1" title="Where its point is: at a height on the body, at a landmark, or on a limb">
          <span className={labelCls}>Point at</span>
          <select className={selectCls}
            value={atHeight && typeof atHeight.z !== 'number' ? `z:${atHeight.z}` : atLandmark ? `l:${atLandmark.landmark}` : atLimb ? `m:${atLimb.limb}` : 'custom'}
            onChange={(e) => {
              const [k, v] = e.target.value.split(':');
              if (k === 'z') onPatch({ apex: { z: v as BodyHeight, dz: atHeight?.dz, x: atHeight?.x ?? 0.09, back: atHeight?.back }, round: undefined }, false);
              else if (k === 'l') onPatch({ apex: { landmark: v as (typeof LANDMARKS)[number] }, round: undefined }, false);
              else if (k === 'm') onPatch({ apex: { limb: v as FormLimbName, along: atLimb?.along ?? 'joint', face: atLimb?.face ?? [0, 1, 0] } }, false);
            }}>
            {HEIGHTS.map((h) => <option key={h} value={`z:${h}`}>{h === 'hps' ? 'Neck point height' : `${h[0].toUpperCase()}${h.slice(1)} height`}</option>)}
            {LANDMARKS.map((l) => <option key={l} value={`l:${l}`}>{l === 'bustPoint' ? 'Bust point' : l === 'shoulderPoint' ? 'Shoulder point' : 'Arm root'}</option>)}
            {LIMBS.map((m) => <option key={m.id} value={`m:${m.id}`}>{m.label}</option>)}
            {((atHeight && typeof atHeight.z === 'number') || (!atHeight && !atLandmark && !atLimb)) && <option value="custom">Custom point</option>}
          </select>
        </label>
        {!dart.round && (
          <label className="flex flex-col gap-1" title="Which way it runs from its point toward its open end">
            <span className={labelCls}>Runs</span>
            <select className={selectCls} value={dir} onChange={(e) => onPatch({ direction: DIRECTIONS.find((d) => d.id === e.target.value)?.v, to: undefined }, false)}>
              {DIRECTIONS.map((d) => <option key={d.id} value={d.id}>{d.label}</option>)}
              {dir === 'custom' && <option value="custom">{dart.to ? 'Toward a point' : 'Custom'}</option>}
            </select>
          </label>
        )}
      </div>
      {atHeight && (
        <>
          <FieldSlider title="Across from centre" tip="How far across from the centre, either side when mirrored" value={atHeight.x ?? 0} min={0} max={0.25} step={0.002} onChange={(v) => onPatch({ apex: { ...atHeight, x: v } })} />
          <FieldSlider title="Above that height" tip="Raised (or lowered, below zero) from the named height" value={atHeight.dz ?? 0} min={-0.2} max={0.2} step={0.002} onChange={(v) => onPatch({ apex: { ...atHeight, dz: v } })} />
          <Check label="On the back" tip="On the back of the body instead of the front" checked={!!atHeight.back} onChange={(v) => onPatch({ apex: { ...atHeight, back: v } }, false)} />
        </>
      )}
      {atLimb && (
        <>
          <Check label="At joint (elbow / ankle)" tip="Place the apex at the limb's joint; off, place by percentage along the limb" checked={atLimb.along === 'joint'}
            onChange={(v) => onPatch({ apex: { ...atLimb, along: v ? 'joint' : 0.18 } }, false)} />
          {typeof atLimb.along === 'number' && (
            <FieldSlider title="Along limb" tip="How far along the limb from its root" value={atLimb.along} min={0} max={1} step={0.01} unit="%" scale={100}
              onChange={(v) => onPatch({ apex: { ...atLimb, along: v } })} />
          )}
        </>
      )}
      {!dart.round && (
        <>
          <FieldSlider title="Length" tip="How far it runs from its point; 0 runs on until it meets a seam or an edge (single-ended, open there)" value={dart.length ?? 0} min={0} max={0.4} step={0.005} onChange={(v) => onPatch({ length: v > 0 ? v : undefined })} />
          <FieldSlider title="Other end" tip="Double-ended (a fish-eye inside a panel): it also runs this far back the other way; 0 for single-ended" value={dart.back ?? 0} min={0} max={0.3} step={0.005} onChange={(v) => onPatch({ back: v > 0 ? v : undefined })} />
        </>
      )}
      <Check label="Pair, left and right" tip="Also its mirror image across the body's centre" checked={!!dart.mirror} onChange={(v) => onPatch({ mirror: v }, false)} />
      {atLimb && (
        <Check label="Round the limb" tip="From the seam under the limb round to its point (an elbow's dart), not straight; its length and other end are not used" checked={!!dart.round} onChange={(v) => onPatch({ round: v || undefined }, false)} />
      )}
    </div>
  );
}

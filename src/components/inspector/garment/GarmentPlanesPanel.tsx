import type { GarmentDraft, GarmentPlane, GarmentPlaneSeam } from '../../../types/cloth';
import type { GarmentSettings } from '../../../utils/cloth/garments';
import { Check, FieldSlider, Heading } from './garmentUi';
import { labelCls, removeCls, selectCls, smallButtonCls } from './garmentStyle';

type NamedCut = GarmentPlane & { name?: string };

/**
 * Authoring controls for planar seams (`draft.seams`) and planar cuts
 * (`draft.cuts`), with one-click presets for waist seams, yoke seams,
 * princess seams, and centre-back zip openings.
 */
export function GarmentPlanesPanel({ draft, s, setDraft }: {
  draft: GarmentDraft;
  s: GarmentSettings & GarmentDraft;
  setDraft: (d: GarmentDraft, settle?: boolean) => void;
}) {
  const seams = draft.seams ?? [];
  const cuts = draft.cuts ?? [];

  const nextName = (base: string, existing: (string | undefined)[]) => {
    const taken = new Set(existing.filter(Boolean));
    if (!taken.has(base)) return base;
    let k = 2;
    while (taken.has(`${base}${k}`)) k++;
    return `${base}${k}`;
  };

  const setSeams = (next: GarmentPlaneSeam[], settle = false) =>
    setDraft({ ...draft, seams: next.length ? next : undefined }, settle);
  const patchSeam = (i: number, p: Partial<GarmentPlaneSeam>, settle = true) =>
    setSeams(seams.map((sm, j) => (j === i ? { ...sm, ...p } : sm)), settle);

  const setCuts = (next: NamedCut[], settle = false) =>
    setDraft({ ...draft, cuts: next.length ? next : undefined }, settle);
  const patchCut = (i: number, p: Partial<NamedCut>, settle = true) =>
    setCuts(cuts.map((ct, j) => (j === i ? { ...ct, ...p } : ct)), settle);

  const addPresetSeam = (preset: 'waist' | 'yoke' | 'princess' | 'backZip') => {
    const names = seams.map((sm) => sm.name);
    if (preset === 'waist') {
      setSeams([...seams, { name: nextName('waist', names), point: { z: 'waist' }, normal: [0, 0, 1], on: ['skin'] }]);
    } else if (preset === 'yoke') {
      const point = s.top === 'neck' ? { z: 'shoulder' as const, dz: -0.06 } : { z: 'waist' as const, dz: -0.07 };
      setSeams([...seams, { name: nextName('yoke', names), point, normal: [0, 0, 1], on: ['skin'] }]);
    } else if (preset === 'princess') {
      setSeams([...seams, { name: nextName('princess', names), point: { landmark: 'bustPoint' }, normal: [1, 0, 0], mirror: true, on: ['skin'] }]);
    } else {
      const name = nextName('zip', names);
      const curTrims = draft.trims ?? s.trims ?? [];
      const hasZip = curTrims.some((t) => t.along === name);
      setDraft({
        ...draft,
        seams: [...seams, { name, point: [0, 0, 0], normal: [1, 0, 0], front: false, open: true, on: ['skin'] }],
        trims: hasZip ? draft.trims : [...curTrims, { kind: 'zipper', along: name, fastened: true }],
      });
    }
  };

  const addCut = () => {
    const name = nextName('cut', cuts.map((c) => c.name));
    setCuts([...cuts, { name, point: { z: 'waist', dz: 0.08 }, normal: [0, 1, 0], front: false, on: ['skin'] }]);
  };

  return (
    <div className="flex flex-col gap-2 pt-1 border-t border-slate-200/70 dark:border-slate-700/70">
      <Heading>Seams &amp; cuts</Heading>
      {!s.over && (
        <div className="flex flex-wrap gap-1.5">
          <button type="button" className={smallButtonCls} onClick={() => addPresetSeam('waist')} title="Horizontal waist seam (needed to gather or pleat a dress skirt into its bodice)">
            Waist seam
          </button>
          <button type="button" className={smallButtonCls} onClick={() => addPresetSeam('yoke')} title="Horizontal shoulder or hip yoke seam">
            Yoke seam
          </button>
          <button type="button" className={smallButtonCls} onClick={() => addPresetSeam('princess')} title="Vertical princess seams through the bust points, mirrored left and right">
            Princess seams
          </button>
          <button type="button" className={smallButtonCls} onClick={() => addPresetSeam('backZip')} title="Open centre-back seam fastened with a zipper">
            Centre-back zip opening
          </button>
        </div>
      )}
      {seams.map((sm, i) => {
        const atHeight = !Array.isArray(sm.point) && 'z' in sm.point ? sm.point : null;
        return (
          <div key={i} className="flex flex-col gap-1.5 p-2 rounded-md bg-white/60 dark:bg-slate-800/40 border border-slate-200/70 dark:border-slate-700/70">
            <div className="flex items-center gap-1.5">
              <input className={`${selectCls} flex-1`} value={sm.name} title="Seam name (referenced by gathers, pleats, trims or boning)"
                onChange={(e) => patchSeam(i, { name: e.target.value }, false)} />
              <Check label="Open" tip="Leave the seam unsewn as an opening/slit" checked={!!sm.open}
                onChange={(v) => patchSeam(i, { open: v || undefined }, false)} />
              <Check label="Pair" tip="Mirror across x = 0 (named L and R)" checked={!!sm.mirror}
                onChange={(v) => patchSeam(i, { mirror: v || undefined }, false)} />
              <button type="button" className={removeCls} title="Remove seam" onClick={() => setSeams(seams.filter((_, j) => j !== i))}>×</button>
            </div>
            {atHeight && (
              <FieldSlider title="Height offset" tip="Raise or lower this plane relative to its landmark height"
                value={atHeight.dz ?? 0} min={-0.35} max={0.35} step={0.005}
                onChange={(v) => patchSeam(i, { point: { ...atHeight, dz: v } })} />
            )}
          </div>
        );
      })}
      <div className="flex items-center justify-between">
        <span className={labelCls}>Cut planes</span>
        <button type="button" className={smallButtonCls} onClick={addCut} title="Cut away cloth on one side of a plane (backless cut, asymmetrical neckline)">
          Add cut plane
        </button>
      </div>
      {cuts.map((ct, i) => {
        const atHeight = !Array.isArray(ct.point) && 'z' in ct.point ? ct.point : null;
        return (
          <div key={i} className="flex flex-col gap-1.5 p-2 rounded-md bg-white/60 dark:bg-slate-800/40 border border-slate-200/70 dark:border-slate-700/70">
            <div className="flex items-center gap-1.5">
              <input className={`${selectCls} flex-1`} value={ct.name ?? `cut${i + 1}`} title="Cut edge name"
                onChange={(e) => patchCut(i, { name: e.target.value || undefined }, false)} />
              <button type="button" className={removeCls} title="Remove cut plane" onClick={() => setCuts(cuts.filter((_, j) => j !== i))}>×</button>
            </div>
            {atHeight && (
              <FieldSlider title="Height offset" tip="Raise or lower this cut plane relative to its landmark height"
                value={atHeight.dz ?? 0} min={-0.35} max={0.35} step={0.005}
                onChange={(v) => patchCut(i, { point: { ...atHeight, dz: v } })} />
            )}
          </div>
        );
      })}
    </div>
  );
}

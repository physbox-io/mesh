import type { GarmentDraft, GarmentElastic, GarmentQuilting, GarmentRod, QuiltingPattern } from '../../../types/cloth';
import { QUILTING_PATTERNS, ROD_KINDS } from '../../../utils/cloth/clothValidate';
import { QUILTING_DEFAULTS, quiltingSettings, type GarmentSettings } from '../../../utils/cloth/garments';
import { Check, FieldSlider, Heading } from './garmentUi';
import { labelCls, removeCls, selectCls, smallButtonCls } from './garmentStyle';

const ROD_LABELS: Record<NonNullable<GarmentRod['kind']>, string> = {
  spiralSteel: 'Spiral steel',
  flatSteel: 'Flat steel',
  plastic: 'Plastic (Rigilene)',
  hoopSteel: 'Hoop steel',
};

const QUILT_LABELS: Record<QuiltingPattern, string> = {
  diamond: 'Diamond',
  channel: 'Channel',
  box: 'Box',
  grid: 'Grid',
};

const STRUCTURE_LINES = ['waist', 'cuff', 'hem', 'top', 'neckline', 'side', 'princessL', 'princessR', 'hoop'] as const;

/**
 * Structure & shaping controls for `draft.pressed` (3D steam-blocked curvature),
 * `draft.quilting` (puffed stitched chambers), `draft.elastics` (gathered
 * elastic bands), and `draft.rods` (corsetry/hoop boning).
 */
export function GarmentStructurePanel({ draft, s, setDraft }: {
  draft: GarmentDraft;
  s: GarmentSettings & GarmentDraft;
  setDraft: (d: GarmentDraft, settle?: boolean) => void;
}) {
  const elastics = draft.elastics ?? [];
  const rods = draft.rods ?? [];
  const q = quiltingSettings(draft);

  const setElastics = (next: GarmentElastic[], settle = false) =>
    setDraft({ ...draft, elastics: next.length ? next : undefined }, settle);
  const patchElastic = (i: number, p: Partial<GarmentElastic>, settle = true) =>
    setElastics(elastics.map((el, j) => (j === i ? { ...el, ...p } : el)), settle);
  const addElastic = () =>
    setElastics([...elastics, { along: s.over ? 'top' : s.top === 'neck' ? 'cuff' : 'top', ratio: 0.75, stiffness: 12 }]);

  const setRods = (next: GarmentRod[], settle = false) =>
    setDraft({ ...draft, rods: next.length ? next : undefined }, settle);
  const patchRod = (i: number, p: Partial<GarmentRod>, settle = true) =>
    setRods(rods.map((r, j) => (j === i ? { ...r, ...p } : r)), settle);
  const addRod = () => {
    const defaultLine = (draft.seams ?? []).some((sm) => sm.name === 'princess' && sm.mirror) ? 'princessL' : 'side';
    setRods([...rods, { along: defaultLine, kind: 'spiralSteel' }]);
  };

  const toggleQuilting = (on: boolean) => {
    if (on) {
      setDraft({ ...draft, quilting: { ...QUILTING_DEFAULTS } });
    } else {
      const nextLining = typeof draft.lining === 'object' && draft.lining && draft.lining.quilting
        ? { ...draft.lining, quilting: undefined }
        : draft.lining;
      setDraft({ ...draft, quilting: undefined, lining: nextLining });
    }
  };
  const patchQuilting = (p: Partial<GarmentQuilting>, settle = true) => {
    const cur = typeof draft.quilting === 'object' && draft.quilting ? draft.quilting : q ?? QUILTING_DEFAULTS;
    setDraft({ ...draft, quilting: { ...cur, ...p } }, settle);
  };

  const seamNames = (draft.seams ?? []).flatMap((sm) => (sm.mirror ? [`${sm.name}L`, `${sm.name}R`] : [sm.name]));
  const allLines = [...new Set([...STRUCTURE_LINES, ...seamNames])];

  return (
    <div className="flex flex-col gap-2 pt-1 border-t border-slate-200/70 dark:border-slate-700/70">
      <Heading>Structure &amp; quilting</Heading>
      <Check
        label="3D steam-blocked shape"
        tip="Rest bending stencils at the modelled 3D curvature rather than flat (structured cap crown, moulded bodice)"
        checked={!!draft.pressed}
        onChange={(v) => setDraft({ ...draft, pressed: v ? true : undefined })}
      />

      <Check
        label="Quilting"
        tip="Puffed quilted chambers stitched between outer shell and inner backing/lining"
        checked={!!q}
        onChange={toggleQuilting}
      />
      {q && (
        <div className="flex flex-col gap-1.5 p-2 rounded-md bg-white/60 dark:bg-slate-800/40 border border-slate-200/70 dark:border-slate-700/70">
          <div className="grid grid-cols-[auto_1fr_auto] gap-1.5 items-center">
            <span className={labelCls}>Pattern</span>
            <select className={selectCls} value={q.pattern} onChange={(e) => patchQuilting({ pattern: e.target.value as QuiltingPattern }, false)}>
              {QUILTING_PATTERNS.map((pat) => <option key={pat} value={pat}>{QUILT_LABELS[pat]}</option>)}
            </select>
            <Check label="Stitch" tip="Draw topstitching along quilting lines" checked={q.stitch}
              onChange={(v) => patchQuilting({ stitch: v }, false)} />
          </div>
          <div className="grid grid-cols-2 gap-1.5">
            <FieldSlider title="Spacing" tip="Distance between quilting stitch lines" value={q.spacing} min={0.02} max={0.25} step={0.005}
              onChange={(v) => patchQuilting({ spacing: v })} />
            <FieldSlider title="Puff" tip="Outward loft height at the centre of each quilted chamber" value={q.puff} min={0} max={0.04} step={0.001}
              onChange={(v) => patchQuilting({ puff: v })} />
          </div>
        </div>
      )}

      <datalist id="garment-structure-lines">
        {allLines.map((l) => <option key={l} value={l} />)}
      </datalist>

      <div className="flex items-center justify-between">
        <span className={labelCls}>Elastics</span>
        <button type="button" className={smallButtonCls} onClick={addElastic} title="Embed an elastic band along a garment edge or seam">
          Add elastic
        </button>
      </div>
      {elastics.map((el, i) => (
        <div key={i} className="flex flex-col gap-1.5 p-2 rounded-md bg-white/60 dark:bg-slate-800/40 border border-slate-200/70 dark:border-slate-700/70">
          <div className="grid grid-cols-[auto_1fr_auto] gap-1.5 items-center">
            <span className={labelCls}>Along</span>
            <input className={selectCls} list="garment-structure-lines" value={el.along}
              onChange={(e) => patchElastic(i, { along: e.target.value }, false)} />
            <button type="button" className={removeCls} title="Remove elastic" onClick={() => setElastics(elastics.filter((_, j) => j !== i))}>×</button>
          </div>
          <div className="grid grid-cols-2 gap-1.5">
            <FieldSlider title="Ratio" tip="Relaxed elastic length over flat cut length" value={el.ratio ?? 0.75} min={0.3} max={1} step={0.01} unit="%" scale={100}
              onChange={(v) => patchElastic(i, { ratio: v })} />
            <FieldSlider title="Stiffness" tip="Axial elastic stiffness E·A (newtons)" value={el.stiffness ?? 12} min={1} max={80} step={1} unit="N" scale={1}
              onChange={(v) => patchElastic(i, { stiffness: v })} />
          </div>
        </div>
      ))}

      <div className="flex items-center justify-between">
        <span className={labelCls}>Boning</span>
        <button type="button" className={smallButtonCls} onClick={addRod} title="Insert a stiff boning channel along a seam or edge">
          Add boning
        </button>
      </div>
      {rods.map((r, i) => (
        <div key={i} className="grid grid-cols-[1fr_1fr_auto] gap-1.5 items-center p-2 rounded-md bg-white/60 dark:bg-slate-800/40 border border-slate-200/70 dark:border-slate-700/70">
          <input className={selectCls} list="garment-structure-lines" value={r.along} title="Line or seam for this bone"
            onChange={(e) => patchRod(i, { along: e.target.value }, false)} />
          <select className={selectCls} value={r.kind ?? 'spiralSteel'} title="Boning material and stiffness"
            onChange={(e) => patchRod(i, { kind: e.target.value as NonNullable<GarmentRod['kind']> }, false)}>
            {ROD_KINDS.map((k) => <option key={k} value={k}>{ROD_LABELS[k]}</option>)}
          </select>
          <button type="button" className={removeCls} title="Remove boning" onClick={() => setRods(rods.filter((_, j) => j !== i))}>×</button>
        </div>
      ))}
    </div>
  );
}

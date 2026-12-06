import { useEffect } from 'react';
import type { GarmentDraft, GarmentPlane, GarmentPlaneSeam } from '../../../types/cloth';
import type { GarmentSettings } from '../../../utils/cloth/garments';
import { useGarmentSculpt } from '../../../store/garmentSculptStore';
import { Check, FieldSlider, Heading } from './garmentUi';
import { labelCls, removeCls, selectCls, smallButtonCls } from './garmentStyle';

type NamedCut = GarmentPlane & { name?: string };

type PlaneAxisPreset = 'z' | 'x' | 'y' | 'diagPos' | 'diagNeg';

function detectPreset(n: readonly number[]): PlaneAxisPreset {
  const nx = n[0] ?? 0, ny = n[1] ?? 0, nz = n[2] ?? 1;
  const ax = Math.abs(nx), ay = Math.abs(ny), az = Math.abs(nz);
  if (ax > 0.45 && az > 0.45 && ay < 0.35) return nx * nz >= 0 ? 'diagPos' : 'diagNeg';
  if (ax >= ay && ax >= az) return 'x';
  if (ay >= ax && ay >= az) return 'y';
  return 'z';
}

function normalForPreset(preset: PlaneAxisPreset): [number, number, number] {
  switch (preset) {
    case 'x': return [1, 0, 0];
    case 'y': return [0, 1, 0];
    case 'diagPos': return [0.7071, 0, 0.7071];
    case 'diagNeg': return [-0.7071, 0, 0.7071];
    default: return [0, 0, 1];
  }
}

/** Tilt angle in degrees in the XZ plane (`atan2(nx, nz)`), or YZ plane (`atan2(nz, |ny|)`) for front/back planes. */
function tiltDegOf(n: readonly number[]): number {
  const nx = n[0] ?? 0, ny = n[1] ?? 0, nz = n[2] ?? 1;
  if (Math.abs(ny) > Math.abs(nx) + 1e-4) {
    return Math.round((Math.atan2(nz, Math.abs(ny)) * 180) / Math.PI);
  }
  return Math.round((Math.atan2(nx, nz) * 180) / Math.PI);
}

function normalWithTilt(n: readonly number[], deg: number): [number, number, number] {
  const rad = (deg * Math.PI) / 180;
  const r4 = (v: number) => Math.round(v * 1e4) / 1e4;
  const nx = n[0] ?? 0, ny = n[1] ?? 0;
  if (Math.abs(ny) > Math.abs(nx) + 1e-4) {
    const signY = ny < 0 ? -1 : 1;
    // Keep a tiny non-zero |ny| at ±90° so subsequent ticks stay in the YZ plane
    const cy = Math.max(1e-3, Math.cos(rad)) * signY;
    return [0, r4(cy), r4(Math.sin(rad))];
  }
  return [r4(Math.sin(rad)), 0, r4(Math.cos(rad))];
}

function sideOf(front: boolean | undefined): 'both' | 'front' | 'back' {
  return front === true ? 'front' : front === false ? 'back' : 'both';
}

function sideToFront(side: string): boolean | undefined {
  return side === 'front' ? true : side === 'back' ? false : undefined;
}

/**
 * Authoring controls for planar seams (`draft.seams`) and planar cuts
 * (`draft.cuts`), with one-click presets, normal/tilt orientation,
 * front/back/both scope, landmark X/Z offsets, and translucent 3D plane preview.
 */
export function GarmentPlanesPanel({ draft, s, setDraft }: {
  draft: GarmentDraft;
  s: GarmentSettings & GarmentDraft;
  setDraft: (d: GarmentDraft, settle?: boolean) => void;
}) {
  const seams = draft.seams ?? [];
  const cuts = draft.cuts ?? [];
  const setHighlight = (highlightPlane: { kind: 'seam' | 'cut'; index: number } | null) =>
    useGarmentSculpt.getState().set({ highlightPlane });

  useEffect(() => () => {
    useGarmentSculpt.getState().set({ highlightPlane: null });
  }, []);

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

  const renderPointSliders = (pl: GarmentPlane, onPatch: (p: Partial<GarmentPlane>, settle?: boolean) => void) => {
    const pt = pl.point;
    if (Array.isArray(pt)) {
      return (
        <div className="grid grid-cols-2 gap-1.5">
          <FieldSlider title="X offset" tip="Horizontal offset from centre" value={pt[0]} min={-0.3} max={0.3} step={0.005}
            onChange={(v) => onPatch({ point: [v, pt[1], pt[2]] })} />
          <FieldSlider title="Z height" tip="Vertical height above floor" value={pt[2]} min={0} max={1.8} step={0.005}
            onChange={(v) => onPatch({ point: [pt[0], pt[1], v] })} />
        </div>
      );
    }
    if ('z' in pt) {
      return (
        <FieldSlider title="Height offset" tip="Raise or lower this plane relative to its landmark height"
          value={pt.dz ?? 0} min={-0.35} max={0.35} step={0.005}
          onChange={(v) => onPatch({ point: { ...pt, dz: v } })} />
      );
    }
    if ('landmark' in pt) {
      const off = pt.offset ?? [0, 0, 0];
      return (
        <div className="grid grid-cols-2 gap-1.5">
          <FieldSlider title="X offset" tip="Shift plane horizontally from its landmark (e.g. princess seam width)"
            value={off[0]} min={-0.12} max={0.12} step={0.002}
            onChange={(v) => onPatch({ point: { ...pt, offset: [v, off[1], off[2]] } })} />
          <FieldSlider title="Z offset" tip="Shift plane vertically from its landmark"
            value={off[2]} min={-0.15} max={0.15} step={0.002}
            onChange={(v) => onPatch({ point: { ...pt, offset: [off[0], off[1], v] } })} />
        </div>
      );
    }
    return null;
  };

  const renderPlaneControls = (pl: GarmentPlane, onPatch: (p: Partial<GarmentPlane>, settle?: boolean) => void) => (
    <>
      <div className="grid grid-cols-2 gap-1.5">
        <label className="flex flex-col gap-0.5" title="Plane orientation (normal direction)">
          <span className={labelCls}>Orientation</span>
          <select
            className={selectCls}
            value={detectPreset(pl.normal)}
            onChange={(e) => onPatch({ normal: normalForPreset(e.target.value as PlaneAxisPreset) }, false)}
          >
            <option value="z">Horizontal (Z)</option>
            <option value="x">Vertical (X)</option>
            <option value="y">Front/Back (Y)</option>
            <option value="diagPos">Diagonal +45°</option>
            <option value="diagNeg">Diagonal −45°</option>
          </select>
        </label>
        <label className="flex flex-col gap-0.5" title="Limit this plane to front, back, or both sides of the garment">
          <span className={labelCls}>Side</span>
          <select
            className={selectCls}
            value={sideOf(pl.front)}
            onChange={(e) => onPatch({ front: sideToFront(e.target.value) }, false)}
          >
            <option value="both">Front &amp; back</option>
            <option value="front">Front only</option>
            <option value="back">Back only</option>
          </select>
        </label>
      </div>
      <FieldSlider
        title="Tilt"
        tip="Rotate the plane normal angle (degrees)"
        value={tiltDegOf(pl.normal)}
        min={-90}
        max={90}
        step={2}
        unit="°"
        scale={1}
        onChange={(deg) => onPatch({ normal: normalWithTilt(pl.normal, deg) })}
      />
      {renderPointSliders(pl, onPatch)}
    </>
  );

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
      {seams.map((sm, i) => (
        <div
          key={i}
          onMouseEnter={() => setHighlight({ kind: 'seam', index: i })}
          onMouseLeave={() => setHighlight(null)}
          className="flex flex-col gap-1.5 p-2 rounded-md bg-white/60 dark:bg-slate-800/40 border border-slate-200/70 dark:border-slate-700/70"
        >
          <div className="flex items-center gap-1.5">
            <input className={`${selectCls} flex-1`} value={sm.name} title="Seam name (referenced by gathers, pleats, trims or boning)"
              onChange={(e) => patchSeam(i, { name: e.target.value }, false)} />
            <Check label="Open" tip="Leave the seam unsewn as an opening/slit" checked={!!sm.open}
              onChange={(v) => patchSeam(i, { open: v || undefined }, false)} />
            <Check label="Pair" tip="Mirror across x = 0 (named L and R)" checked={!!sm.mirror}
              onChange={(v) => patchSeam(i, { mirror: v || undefined }, false)} />
            <button type="button" className={removeCls} title="Remove seam" onClick={() => { setHighlight(null); setSeams(seams.filter((_, j) => j !== i)); }}>×</button>
          </div>
          {renderPlaneControls(sm, (p, settle) => patchSeam(i, p, settle))}
        </div>
      ))}
      <div className="flex items-center justify-between">
        <span className={labelCls}>Cut planes</span>
        <button type="button" className={smallButtonCls} onClick={addCut} title="Cut away cloth on one side of a plane (backless cut, asymmetrical neckline)">
          Add cut plane
        </button>
      </div>
      {cuts.map((ct, i) => (
        <div
          key={i}
          onMouseEnter={() => setHighlight({ kind: 'cut', index: i })}
          onMouseLeave={() => setHighlight(null)}
          className="flex flex-col gap-1.5 p-2 rounded-md bg-white/60 dark:bg-slate-800/40 border border-slate-200/70 dark:border-slate-700/70"
        >
          <div className="flex items-center gap-1.5">
            <input className={`${selectCls} flex-1`} value={ct.name ?? `cut${i + 1}`} title="Cut edge name"
              onChange={(e) => patchCut(i, { name: e.target.value || undefined }, false)} />
            <Check label="Pair" tip="Mirror across x = 0" checked={!!ct.mirror}
              onChange={(v) => patchCut(i, { mirror: v || undefined }, false)} />
            <button type="button" className={removeCls} title="Remove cut plane" onClick={() => { setHighlight(null); setCuts(cuts.filter((_, j) => j !== i)); }}>×</button>
          </div>
          {renderPlaneControls(ct, (p, settle) => patchCut(i, p, settle))}
        </div>
      ))}
    </div>
  );
}

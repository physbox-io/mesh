import { SettledColorInput } from '../../SettledInputs';
import { SliderValue } from '../../SliderValue';
import type { SceneNode } from '../../../types/scene';
import type { GarmentPieceFabric } from '../../../types/cloth';
import { FabricSelect } from './FabricSelect';
import { Heading } from './garmentUi';
import { cardCls, hex, labelCls, removeCls, rgbaOf, selectCls } from './garmentStyle';
import { useClothPieces, useGarmentWriters } from './useGarmentDraft';

/**
 * Each piece of a garment, its own panels and what is sewn on, in a fabric,
 * colour or grain angle of its own (GarmentDraft.pieceFabrics & pieceGrains),
 * with its flat size and how far it stretched to lie flat.
 */
export function GarmentPiecesCard({ node }: { node: SceneNode }) {
  const { setDraft } = useGarmentWriters(node);
  const pieces = useClothPieces(node);
  const draft = node.cloth?.garment;
  if (!draft) return null;
  const list = draft.pieceFabrics ?? [];
  const grains = draft.pieceGrains ?? {};
  const exact = (piece: string) => list.find((f) => f.piece === piece);
  const write = (piece: string, p: Partial<GarmentPieceFabric> | null) => {
    const rest = list.filter((f) => f.piece !== piece);
    const merged = p ? { ...exact(piece), ...p, piece } : null;
    const keep = merged && (merged.material || merged.rgba || merged.materialOverrides || merged.inside) ? [...rest, merged] : rest;
    const nextGrains = p === null ? Object.fromEntries(Object.entries(grains).filter(([k]) => k !== piece)) : grains;
    setDraft({
      ...draft,
      pieceFabrics: keep.length ? keep : undefined,
      pieceGrains: Object.keys(nextGrains).length ? nextGrains : undefined,
    }, !!(p?.rgba || p?.inside));
  };
  const setGrain = (piece: string, deg: number) => {
    const next = { ...grains };
    if (Math.abs(deg) < 1e-6) delete next[piece];
    else next[piece] = deg;
    setDraft({ ...draft, pieceGrains: Object.keys(next).length ? next : undefined }, true);
  };
  // Fused to interfacing (GarmentDraft.interfacing): as built; a change writes the whole list, so the kind's default is kept as it was shown.
  const fuse = (piece: string, on: boolean) => {
    const now = draft.interfacing ?? pieces.filter((q) => q.interfacing).map((q) => ({ piece: q.piece, kind: q.interfacing }));
    const rest = now.filter((f) => f.piece !== piece);
    setDraft({ ...draft, interfacing: on ? [...rest, { piece, kind: 'woven' }] : rest });
  };
  // Entries naming a pair or a group (front, pocket) that no piece is named exactly.
  const shared = list.filter((f) => !pieces.some((p) => p.piece === f.piece));
  return (
    <div className={cardCls}>
      <Heading>Pieces</Heading>
      {!pieces.length && <span className="text-xs text-slate-500 dark:text-slate-400">The pieces show here once the garment is built.</span>}
      {pieces.map((p) => {
        const own = exact(p.piece);
        const grain = grains[p.piece] ?? 0;
        const hasOwn = !!own || Object.hasOwn(grains, p.piece);
        const w = p.flat ? Math.round((Math.max(...p.flat.uv.map((q) => q[0])) - Math.min(...p.flat.uv.map((q) => q[0]))) * 1000) : null;
        const h = p.flat ? Math.round((Math.max(...p.flat.uv.map((q) => q[1])) - Math.min(...p.flat.uv.map((q) => q[1]))) * 1000) : null;
        return (
          <div key={p.piece} className="grid grid-cols-[1fr_auto_auto_auto_auto_auto_auto] gap-1.5 items-center">
            <span className={`${labelCls} truncate`} title={w !== null ? `${w} × ${h} mm flat; stretched ${((p.flat?.strain95 ?? 0) * 100).toFixed(1)}% to lie flat` : p.piece}>
              {p.piece}{w !== null && <span className="text-slate-400"> · {w}×{h}</span>}
            </span>
            <FabricSelect className={`${selectCls} w-24`} value={own?.material ?? ''} title="Its fabric; the garment's unless set" inherit="Garment's" onChange={(m) => write(p.piece, { material: m || undefined })} />
            <span title="Grain angle (0° straight, 45° bias, 90° cross-grain)">
              <SliderValue value={grain} onChange={(v) => setGrain(p.piece, v)} decimals={0} min={-90} max={90} unit="°" className="text-xs text-slate-500 dark:text-slate-400" />
            </span>
            <SettledColorInput value={hex(own?.rgba ?? p.rgba)} onChange={(c) => write(p.piece, { rgba: rgbaOf(c, (own?.rgba ?? p.rgba)[3] ?? 1) })} className="w-7 h-6 border border-slate-200 dark:border-slate-700 rounded cursor-pointer bg-white dark:bg-slate-900" />
            {/* Its face toward the body (two-sided fabric): the garment's inside unless set. */}
            <SettledColorInput value={hex(own?.inside?.rgba ?? (p.role ? undefined : draft.inside?.rgba) ?? own?.rgba ?? p.rgba)} title="Inside colour: its face toward the body" onChange={(c) => write(p.piece, { inside: { ...own?.inside, rgba: rgbaOf(c, (own?.rgba ?? p.rgba)[3] ?? 1) } })} className="w-5 h-5 border border-slate-200 dark:border-slate-700 rounded-full cursor-pointer bg-white dark:bg-slate-900" />
            <input type="checkbox" className="accent-purple-600" checked={!!p.interfacing} title={p.interfacing ? `Fused to ${p.interfacing} interfacing: firmer, and cut in it too` : 'Fuse to interfacing (a collar, a jacket front): firmer, and cut in it too'} onChange={(e) => fuse(p.piece, e.target.checked)} />
            <button type="button" className={removeCls} title="Back to the garment's fabric, colour and grain" disabled={!hasOwn} style={{ visibility: hasOwn ? 'visible' : 'hidden' }} onClick={() => write(p.piece, null)}>×</button>
          </div>
        );
      })}
      {shared.map((f) => (
        <div key={f.piece} className="flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-300">
          <span className="flex-1 truncate" title="Set for every piece this names (a pair, or pieces numbered from it)">{f.piece} (all){f.material ? ` · ${f.material}` : ''}</span>
          {f.rgba && <span className="w-4 h-4 rounded border border-slate-300" style={{ background: hex(f.rgba) }} />}
          <button type="button" className={removeCls} onClick={() => write(f.piece, null)} title="Remove">×</button>
        </div>
      ))}
    </div>
  );
}

// How a garment's sleeves join the body: set in, raglan or cut on. The
// draft's `sleeveCut` (or, each sleeve set apart, `sleeveCutL`/`sleeveCutR`),
// the fields MCP writes, with the same default (sleeveCut in garments.ts).

import type { GarmentDraft, SleeveCut } from '../../../types/cloth';
import { sleeveCut } from '../../../utils/cloth/garments';

const CHOICES: readonly [SleeveCut, string, string][] = [
  ['setIn', 'Set in', 'An armhole seam round the top of the arm'],
  ['raglan', 'Raglan', 'A seam from the neckline down to under the arm; the sleeve makes the shoulder'],
  ['cutOn', 'Cut on', 'In one with the bodice, no armhole seam (kimono); Armhole drop sets how deep under the arm (dolman)'],
];

function Row({ label, now, onChange }: { label: string; now: SleeveCut; onChange: (v: SleeveCut) => void }) {
  return (
    <div className="flex flex-col gap-1" title="How the sleeve joins the body">
      <span className="text-xs text-slate-500 dark:text-slate-400 font-medium">{label}</span>
      <div className="flex rounded-lg border border-slate-200 dark:border-slate-700 overflow-hidden text-[11px] font-semibold">
        {CHOICES.map(([id, text, tip]) => (
          <button key={id} type="button" title={tip} onClick={() => onChange(id)}
            className={`flex-1 py-1 transition-colors cursor-pointer ${now === id ? 'bg-purple-600 text-white' : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'}`}>{text}</button>
        ))}
      </div>
    </div>
  );
}

/** One row for both sleeves; with each sleeve set apart (`apart`), one per sleeve that is there. */
export function GarmentSleeveCut({ draft, apart, sides, onChange }: { draft: GarmentDraft; apart: boolean; sides: { armL: boolean; armR: boolean }; onChange: (d: GarmentDraft) => void }) {
  if (!apart) return <Row label="Sleeve cut" now={sleeveCut(draft, sides.armL ? 'armL' : 'armR')} onChange={(v) => onChange({ ...draft, sleeveCut: v, sleeveCutL: undefined, sleeveCutR: undefined })} />;
  return (
    <>
      {sides.armL && <Row label="Left sleeve cut" now={sleeveCut(draft, 'armL')} onChange={(v) => onChange({ ...draft, sleeveCutL: v })} />}
      {sides.armR && <Row label="Right sleeve cut" now={sleeveCut(draft, 'armR')} onChange={(v) => onChange({ ...draft, sleeveCutR: v })} />}
    </>
  );
}

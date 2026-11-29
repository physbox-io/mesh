// A garment's set-in sleeves in one piece or two (a tailored top and under
// sleeve): the draft's `sleevePieces`, the same field MCP writes, the same
// default (one).

import type { GarmentDraft } from '../../../types/cloth';
import { sleevePieces } from '../../../utils/cloth/garments';

const CHOICES = [
  [1, 'One piece', 'An underarm seam; the elbow ease eased in there, the rest an elbow dart'],
  [2, 'Two piece', 'A top and under sleeve, seamed through the crook and down the back of the elbow; no dart'],
] as const;

export function GarmentSleevePieces({ draft, onChange }: { draft: GarmentDraft; onChange: (v: 1 | 2) => void }) {
  const now = sleevePieces(draft);
  return (
    <div className="flex flex-col gap-1" title="How many pieces each sleeve is cut in">
      <span className="text-xs text-slate-500 dark:text-slate-400 font-medium">Sleeve pieces</span>
      <div className="flex rounded-lg border border-slate-200 dark:border-slate-700 overflow-hidden text-[11px] font-semibold">
        {CHOICES.map(([n, text, tip]) => (
          <button key={n} type="button" title={tip} onClick={() => onChange(n)}
            className={`flex-1 py-1 transition-colors cursor-pointer ${now === n ? 'bg-purple-600 text-white' : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'}`}>{text}</button>
        ))}
      </div>
    </div>
  );
}

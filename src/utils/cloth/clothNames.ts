/**
 * The names a garment's draft refers to (its lines, panels and pieces), and
 * which of them match nothing in the garment as modelled. A name that
 * matched nothing used to be ignored without a word: a trim, a pleat or a
 * pull simply did not appear, and an agent could not tell a typo from a
 * design that does not show.
 */

import type { ClothSpec, GarmentDraft } from '../../types/cloth';

/** A line `along` picks: itself, it with an L or R after it (both of a pair), and `top`/`waist` for each other. */
export const linePicks = (name: string, along: string) =>
  name === along
  || (name.length === along.length + 1 && name.startsWith(along))
  || (along === 'top' && (name === 'waist' || name === 'neckline'))
  || (along === 'waist' && name === 'top');

/** A panel `want` picks: itself, or it with an L or R after it (both of a pair). */
const piecePicks = (name: string, want: string) =>
  name === want || (name.length === want.length + 1 && name.startsWith(want) && /[LR]$/.test(name));

/** A piece `want` picks, as pieceFabrics names one: a panel (and its L and R), or a piece sewn on by its name or the name it is numbered from (`pocket` takes pocket_frontL). */
export const pieceNamePicks = (name: string, want: string) => piecePicks(name, want) || name.startsWith(`${want}_`);

const listed = (names: Iterable<string>) => [...new Set(names)].sort().join(', ');

/**
 * What in `draft` (and the cloth's arrange and fasten) names nothing:
 * `lines` every line of the modelled garment, `seams` those sewn between
 * panels, `panels` its panels and `pieces` every piece it was cut into, add-ons
 * included.
 */
export function garmentNameWarnings(draft: Pick<GarmentDraft, 'trims' | 'motifs' | 'quilting' | 'lining' | 'rods' | 'elastics' | 'attached' | 'fullness' | 'pockets' | 'pieceFabrics' | 'pieceGrains' | 'outlines' | 'curves' | 'cords'>, spec: Pick<ClothSpec, 'arrange' | 'fasten'> & { garment?: Pick<GarmentDraft, 'interfacing'> }, lines: string[], seams: string[], panels: string[], pieces: string[]): string[] {
  const out: string[] = [];
  const line = (where: string, along: string | undefined) => {
    if (along === undefined || lines.some((l) => linePicks(l, along))) return;
    out.push(`${where} '${along}' names no line of this garment (its lines: ${listed(lines)}).`);
  };
  (draft.trims ?? []).forEach((t, i) => {
    line(`trims[${i}].along`, t.along);
    if (t.scatter?.on) {
      const names = Array.isArray(t.scatter.on) ? t.scatter.on : [t.scatter.on];
      for (const p of names) if (!panels.some((q) => piecePicks(q, p))) out.push(`trims[${i}].scatter.on '${p}' names no panel (its panels: ${listed(panels)}).`);
    }
  });
  (draft.motifs ?? []).forEach((m, i) => {
    if (m.on && !panels.some((q) => piecePicks(q, m.on!))) out.push(`motifs[${i}].on '${m.on}' names no panel (its panels: ${listed(panels)}).`);
  });
  const qCfg = typeof draft.quilting === 'object' && draft.quilting
    ? draft.quilting
    : typeof draft.lining === 'object' && draft.lining && typeof draft.lining.quilting === 'object' && draft.lining.quilting
      ? draft.lining.quilting
      : null;
  for (const p of qCfg?.panels ?? []) if (!panels.some((q) => piecePicks(q, p))) out.push(`quilting.panels '${p}' names no panel (its panels: ${listed(panels)}).`);
  (draft.rods ?? []).forEach((r, i) => line(`rods[${i}].along`, r.along));
  (draft.elastics ?? []).forEach((e, i) => line(`elastics[${i}].along`, e.along));
  (draft.attached ?? []).forEach((a, i) => line(`attached[${i}].along`, a.along));
  (draft.cords ?? []).forEach((c, i) => line(`cords[${i}].along`, c.along));
  (draft.fullness ?? []).forEach((f, i) => {
    if (seams.some((s) => linePicks(s, f.along))) return;
    out.push(lines.some((l) => linePicks(l, f.along))
      ? `fullness[${i}].along '${f.along}' is an edge, not a seam between panels: add a seam where it goes in (its seams: ${listed(seams) || 'none'}).`
      : `fullness[${i}].along '${f.along}' names no seam of this garment (its seams: ${listed(seams) || 'none'}).`);
    for (const p of f.panels ?? []) if (!panels.some((q) => piecePicks(q, p))) out.push(`fullness[${i}].panels '${p}' names no panel (its panels: ${listed(panels)}).`);
  });
  (draft.curves ?? []).forEach((c, i) => {
    if (!c.on) return;
    const mine = (draft.attached ?? []).some((a) => c.on === a.name || c.on!.startsWith(`${a.name}_`));
    if (mine) return;
    out.push(pieces.some((q) => q === c.on || q.startsWith(`${c.on}_`))
      ? `curves[${i}].on '${c.on}' is a piece the garment's settings make: detach it (physics_detach_piece) to draw on it; the line does nothing until then.`
      : `curves[${i}].on '${c.on}' names no piece sewn on (its pieces: ${listed(pieces)}).`);
  });
  (draft.outlines ?? []).forEach((o, i) => { if (!panels.includes(o.piece)) out.push(`outlines[${i}].piece '${o.piece}' names no panel (its panels: ${listed(panels)}); a piece sewn on is redrawn by its own outline.`); });
  (draft.pockets ?? []).forEach((p, i) => { if (!panels.some((q) => piecePicks(q, p.panel))) out.push(`pockets[${i}].panel '${p.panel}' names no panel (its panels: ${listed(panels)}).`); });
  // A point on a piece (a pull, a fastening) is found on that piece by its exact name; a turn takes a numbered copy's base name too.
  const piece = (where: string, name: string, exact: boolean) => {
    if (pieces.some((q) => q === name || (!exact && q.startsWith(`${name}_`)))) return;
    out.push(`${where} '${name}' names no piece (its pieces: ${listed(pieces)}).`);
  };
  (draft.pieceFabrics ?? []).forEach((f, i) => { if (!pieces.some((q) => pieceNamePicks(q, f.piece))) out.push(`pieceFabrics[${i}].piece '${f.piece}' names no piece (its pieces: ${listed(pieces)}).`); });
  for (const k of Object.keys(draft.pieceGrains ?? {})) {
    if (!pieces.some((q) => pieceNamePicks(q, k))) out.push(`pieceGrains '${k}' names no piece (its pieces: ${listed(pieces)}).`);
  }
  // As given: the kind's own list names pieces only some of its garments have (a collar's separate stand).
  (spec.garment?.interfacing ?? []).forEach((f, i) => { if (!pieces.some((q) => pieceNamePicks(q, f.piece))) out.push(`interfacing[${i}].piece '${f.piece}' names no piece (its pieces: ${listed(pieces)}).`); });
  (spec.arrange ?? []).forEach((a, i) => piece(`arrange[${i}].piece`, a.piece, 'at' in a));
  (spec.fasten ?? []).forEach((f, i) => { piece(`fasten[${i}].a.piece`, f.a.piece, true); piece(`fasten[${i}].b.piece`, f.b.piece, true); });
  return out;
}

/**
 * A set-in sleeve to sew on, drafted by the garment engine itself: the
 * garment modelled again with its own sleeves (its cap shaped to its
 * armhole's length and slant, the ease the fabric takes in, the elbow's room
 * and darts where the fabric needs them, garmentPlan / garmentShell), and
 * that arm's sleeve pieces taken off it as ordinary `attached` entries, each
 * as it lies worn (`worn`, its mesh kept), its seams to itself and to its
 * other piece as `joins`, its cap sewn along the line asked for. Plain data:
 * edited like any other piece. Pure and store-free.
 */

import type { GarmentAttachment, GarmentDraft } from '../../types/cloth';
import type { ClothModel } from './clothModel';

const r5 = (v: number) => Math.round(v * 1e5) / 1e5;

export interface SleeveShape {
  name?: string;
  /** From the shoulder down the arm, metres (default the garment kind's sleeve, or 0.6). */
  length?: number;
  /** Round its end, metres (default as the kind has it). */
  cuff?: number;
  /** In one piece or two (a tailored sleeve's top and under sleeve). Default as the draft has it. */
  pieces?: 1 | 2;
}

export const SLEEVE_DEFAULTS = { length: 0.6 };

/** The garment as it is drafted with its own sleeves, to cut a sleeve from: everything sewn on left off. */
export function sleevedDraft(draft: GarmentDraft, o: SleeveShape, kindSleeve: number): GarmentDraft {
  const { attached: _a, pockets: _p, collar: _c, lapels: _l, belt: _b, beltLoops: _bl, lining: _ln, ...base } = draft;
  void _a; void _p; void _c; void _l; void _b; void _bl; void _ln;
  const length = o.length ?? (kindSleeve > 0.03 ? kindSleeve : SLEEVE_DEFAULTS.length);
  return { ...base, sleeve: length, armhole: 0, ...(o.cuff !== undefined ? { cuff: o.cuff } : {}), ...(o.pieces ? { sleevePieces: o.pieces } : {}) };
}

/**
 * The sleeve pieces of the arm `side` ('L' or 'R') of `model` (the sleeved
 * garment's), as attached entries sewn along `along`; `toForm` takes the
 * model's world to the form's frame.
 */
export function sleeveEntries(model: Pick<ClothModel, 'groups' | 'x0'>, side: 'L' | 'R', along: string, base: string, toForm: (p: number[]) => number[]): GarmentAttachment[] {
  const cap = `armhole${side}`, cuff = `cuff${side}`;
  const pieces = model.groups.filter((g) => !g.role && g.flat?.edges?.some((e) => e.line === cap) && g.flat.edges.some((e) => e.line === cuff) && !g.flat.source);
  if (!pieces.length) return [];
  const named = pieces.map((_, k) => (pieces.length > 1 ? `${base}${k ? 'Under' : 'Top'}` : base));
  // Where each piece's outline positions are, by the shell point they are (seams: the same point on two outlines).
  const byId = new Map<number, { piece: number; at: number }[]>();
  const out: GarmentAttachment[] = pieces.map((g, k) => {
    const f = g.flat!, n = f.outline.length;
    // Its samples: its outline first, in order, then the rest of its points.
    const order = [...f.outline, ...g.particles.map((_, l) => l).filter((l) => !f.outline.includes(l))];
    const at = new Map(order.map((l, i) => [l, i]));
    const worn = order.map((l) => { const p = toForm([model.x0[3 * g.particles[l]], model.x0[3 * g.particles[l] + 1], model.x0[3 * g.particles[l] + 2]]); return [r5(f.uv[l][0]), r5(f.uv[l][1]), r5(p[0]), r5(p[1]), r5(p[2])]; });
    const tris = g.tris.map((l) => at.get(l)!);
    f.outline.forEach((l, i) => { const id = f.ids?.[l]; if (id !== undefined && id >= 0) (byId.get(id) ?? byId.set(id, []).get(id)!).push({ piece: k, at: i }); });
    // Its cap: the stretch of its outline along the armhole.
    const capAt = (f.edges ?? []).map((e, i) => (e.line === cap ? i : -1)).filter((i) => i >= 0);
    const first = capAt.find((i) => !capAt.includes((i - 1 + n) % n)) ?? capAt[0];
    let last = first;
    while (capAt.includes((last + 1) % n) && (last + 1) % n !== first) last = (last + 1) % n;
    return { name: named[k], outline: f.outline.map((l) => [r5(f.uv[l][0]), r5(f.uv[l][1])] as [number, number]), sewn: [first, (last + 1) % n] as [number, number], along, worn, wornTris: tris };
  });
  // Seams: outline stretches whose points are the same shell points (the
  // underarm; a two-piece sleeve's two seams; darts), as joins.
  const done = new Set<string>();
  for (let k = 0; k < pieces.length; k++) {
    const f = pieces[k].flat!, n = f.outline.length, ix = (i: number) => ((i % n) + n) % n;
    const partners = (i: number) => (byId.get(f.ids?.[f.outline[i]] ?? -1) ?? []).filter((q) => !(q.piece === k && q.at === i));
    for (let i = 0; i < n;) {
      let next = i + 1;
      for (const start of partners(i)) {
        const m = pieces[start.piece].flat!.outline.length, im = (v: number) => ((v % m) + m) % m;
        // On while the next point along this outline is the next one along the other, one way.
        let j = i, q = start.at, dir = 0;
        for (let step = 0; step < n; step++) {
          const nx = partners(ix(j + 1)).find((c) => c.piece === start.piece && (dir === 0 ? im(c.at - q) === 1 || im(q - c.at) === 1 : im(c.at - q) === im(dir)));
          if (!nx || ix(j + 1) === i) break;
          if (dir === 0) dir = im(nx.at - q) === 1 ? 1 : -1;
          j = ix(j + 1); q = nx.at;
        }
        if (j === i) continue;
        const a: [number, number] = [i, j], b: [number, number] = dir > 0 ? [start.at, q] : [q, start.at];
        // Each seam once: the stretch on the other side found from there again is the same seam.
        const covers = (pc: number, [p0, p1]: [number, number], mm: number) => { const l: string[] = []; for (let v = p0; ; v = (v + 1) % mm) { l.push(`${pc}:${v}`); if (v === p1) break; } return l; };
        const mine = covers(k, a, n), theirs = covers(start.piece, b, m);
        if (mine.some((c) => done.has(c)) && theirs.some((c) => done.has(c))) continue;
        for (const c of [...mine, ...theirs]) done.add(c);
        (out[k].joins ??= []).push({ a, b, ...(dir < 0 ? { reversed: true } : {}), ...(start.piece !== k ? { with: out[start.piece].name } : {}) });
        if (j > i) next = Math.max(next, j + 1);
      }
      i = next;
    }
  }
  return out;
}

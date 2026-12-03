/**
 * Detaching what a garment's settings make into pieces of its own: a collar,
 * lapels, pockets, a belt and its loops, a button stand, made afresh from a
 * few numbers on every cut, each become an ordinary piece sewn on
 * (GarmentDraft.attached) that keeps the shape, seams, fabric and place it
 * had, and is edited like any other (its outline drawn, its fabric its own).
 * The plan's own darts become entries of the draft's `darts` the same way.
 *
 * Nothing here knows what a collar or a pocket is. Each piece sewn on says
 * what in the draft made it (FlatPattern.source); the pieces one entry makes
 * come off together, with any piece cut or sewn in one with them (a collar
 * runs on along its lapels' gorge); what each is sewn to is read off the
 * model as built (the points it shares with the garment, is tacked to or
 * stitched to). Pure and store-free.
 */

import type { BodyFormMeasurements, ClothMaterial, GarmentAttachment, GarmentDart, GarmentDraft, GarmentInsert } from '../../types/cloth';
import type { ClothModel, ClothRenderGroup } from './clothModel';
import { garmentPlan, lapelDraftCuts } from './garmentPlan';
import { garmentSettings } from './garments';
import { sculptWorn, wornSamples } from './wornShape';
import { sculptField } from './garmentSculpt';

/** A piece sewn on as the model has it: its particles and flat shape, and what made it. */
interface Unit {
  name: string;
  source: string;
  particles: number[];
  uv: [number, number][];
  /** Local indices, in order round it. */
  outline: number[];
  group: ClothRenderGroup;
  /** Local index of each of its points in `group` (itself, for a piece with a group of its own). */
  inGroup: number[];
}

/** The pieces sewn on, by what made each; a piece cut in one with a panel (a lapel) as its own. */
function unitsOf(model: Pick<ClothModel, 'groups'>, body: string): { units: Unit[]; panelParticles: Set<number> } {
  const units: Unit[] = [];
  const panelParticles = new Set<number>();
  const short = (g: ClothRenderGroup) => g.name.slice(body.length + 2);
  for (const g of model.groups) {
    const f = g.flat;
    if (!f) continue;
    if (f.source) {
      units.push({ name: short(g), source: f.source, particles: g.particles.slice(), uv: f.uv.map((q) => [q[0], q[1]]), outline: f.outline.slice(), group: g, inGroup: g.particles.map((_, i) => i) });
      continue;
    }
    // A panel's own points are those it had before the first piece cut in one with it.
    const own = Math.min(g.particles.length, ...(f.parts ?? []).map((p) => p.from));
    g.particles.forEach((p, l) => { if (l < own) panelParticles.add(p); });
    for (const part of f.parts ?? []) {
      const at = new Map(part.points.map((l, i) => [l, i]));
      units.push({
        name: part.name, source: part.source, particles: part.points.map((l) => g.particles[l]), uv: part.points.map((l) => [f.uv[l][0], f.uv[l][1]]),
        outline: part.outline.map((l) => at.get(l)!).filter((i) => i !== undefined), group: g, inGroup: part.points.slice(),
      });
    }
  }
  return { units, panelParticles };
}

/**
 * What can be detached, by what made it: each source and the pieces it makes.
 * From the model's groups, or the viewport's flexes (only their names and flat shapes are read).
 */
export function detachable(groups: { name: string; flat?: { source?: string; parts?: { name: string; source: string }[] } }[], body: string): { source: string; pieces: string[] }[] {
  const by = new Map<string, string[]>();
  const add = (source: string, piece: string) => { if (!source.startsWith('attached.')) (by.get(source) ?? by.set(source, []).get(source)!).push(piece); };
  for (const g of groups) {
    if (g.name.slice(0, g.name.lastIndexOf('__')) !== body) continue;
    if (g.flat?.source) add(g.flat.source, g.name.slice(body.length + 2));
    for (const part of g.flat?.parts ?? []) add(part.source, part.name);
  }
  return [...by].map(([source, pieces]) => ({ source, pieces }));
}

/** A source with no `=`: the field (or list entry) taken away; with one, the field set to that value instead (a stand's width to 0). */
function withoutSource(draft: GarmentDraft, source: string): GarmentDraft {
  const [path, value] = source.split('=');
  const keys = path.split('.');
  const out = structuredClone(draft) as unknown as Record<string, unknown>;
  let at: Record<string, unknown> | unknown[] = out;
  for (let k = 0; k < keys.length - 1; k++) {
    const next = (at as Record<string, unknown>)[keys[k]];
    if (next == null || typeof next !== 'object') return draft;
    at = next as Record<string, unknown>;
  }
  const last = keys[keys.length - 1];
  if (value !== undefined) (at as Record<string, unknown>)[last] = JSON.parse(value);
  else if (Array.isArray(at)) at[Number(last)] = undefined;
  else delete (at as Record<string, unknown>)[last];
  return out as unknown as GarmentDraft;
}

/** The entry a source names, if it is an object (its fabric goes onto the pieces it made). */
function entryOf(draft: GarmentDraft, source: string): Record<string, unknown> | null {
  let at: unknown = draft;
  for (const k of source.split('=')[0].split('.')) { if (at == null || typeof at !== 'object') return null; at = (at as Record<string, unknown>)[k]; }
  return at && typeof at === 'object' && !Array.isArray(at) ? (at as Record<string, unknown>) : null;
}

/** Runs of consecutive outline positions (round it) where `on` holds, longest first. */
function runsWhere(n: number, on: (k: number) => boolean): [number, number][] {
  if (!n) return [];
  if (Array.from({ length: n }, (_, k) => k).every(on)) return [[0, n - 1]];
  let first = 0;
  while (on(first)) first = (first + 1) % n;
  const out: [number, number][] = [];
  for (let s = 0; s < n; s++) {
    const k = (first + s) % n;
    if (!on(k) || on((k - 1 + n) % n)) continue;
    let e = k;
    while (on((e + 1) % n) && (e + 1) % n !== k) e = (e + 1) % n;
    out.push([k, e]);
  }
  const len = ([a, b]: [number, number]) => (b - a + n) % n;
  return out.sort((p, q) => len(q) - len(p));
}

export interface DetachResult {
  draft: GarmentDraft;
  /** The pieces now sewn on of their own, by name. */
  pieces: string[];
  /** What was taken off the draft for them. */
  sources: string[];
}

/**
 * The draft with what made `which` (a piece's name, or a source as
 * `detachable` lists it) taken off, and its pieces (with any cut or sewn in
 * one with them) added to `attached` as they are now. `toForm` takes a point
 * of the model (world) to the garment's frame. Throws, in words, when
 * `which` names a panel, a piece already sewn on of its own, or nothing.
 */
export function detachPieces(draft: GarmentDraft, model: Pick<ClothModel, 'groups' | 'x0' | 'tacks' | 'stitches' | 'bends' | 'bendRest'>, body: string, which: string, toForm: (p: number[]) => number[], form: BodyFormMeasurements, layer = 0): DetachResult {
  const { units, panelParticles } = unitsOf(model, body);
  const target = units.filter((u) => u.name === which || u.source === which);
  if (!target.length) {
    const panel = model.groups.some((g) => g.name === `${body}__${which}`);
    const list = detachable(model.groups, body).map((d) => d.pieces.join('+')).join(', ');
    throw new Error(panel ? `'${which}' is a panel of the garment, not a piece sewn on: redraw it with outlines.` : `'${which}' names no piece sewn on that can be detached${list ? ` (these can: ${list})` : ''}.`);
  }
  if (target.every((u) => u.source.startsWith('attached.'))) throw new Error(`'${which}' is a piece of its own already (${target[0].source.replace('.', '[')}]): edit it there.`);
  // Everything joined to them, pulled in, and everything else made by the same entries.
  const ofUnit = new Map<number, Unit>();
  for (const u of units) for (const p of u.particles) if (!panelParticles.has(p) && !ofUnit.has(p)) ofUnit.set(p, u);
  const links = new Map<Unit, Set<Unit>>();
  const link = (a: Unit | undefined, b: Unit | undefined) => { if (!a || !b || a === b) return; (links.get(a) ?? links.set(a, new Set()).get(a)!).add(b); (links.get(b) ?? links.set(b, new Set()).get(b)!).add(a); };
  for (const u of units) for (const p of u.particles) for (const v of units) if (v !== u && v.particles.includes(p) && !panelParticles.has(p)) link(u, v);
  for (let s = 0; s < model.stitches.length; s += 2) link(ofUnit.get(model.stitches[s]), ofUnit.get(model.stitches[s + 1]));
  for (const tk of model.tacks ?? []) if (!tk.lift) for (const q of tk.tri) link(ofUnit.get(tk.particle), ofUnit.get(q));
  const take = new Set<Unit>(target);
  for (let grew = true; grew;) {
    grew = false;
    for (const u of [...take]) {
      for (const v of links.get(u) ?? []) if (!take.has(v) && !v.source.startsWith('attached.')) { take.add(v); grew = true; }
      for (const v of units) if (!take.has(v) && v.source === u.source) { take.add(v); grew = true; }
    }
  }
  const taken = [...take];
  const sources = [...new Set(taken.map((u) => u.source))];
  const takenParticles = new Set(taken.flatMap((u) => u.particles.filter((p) => !panelParticles.has(p))));
  // Cloth it may be sewn to: the panels, and pieces staying on.
  const host = (p: number) => panelParticles.has(p) || (ofUnit.has(p) && !take.has(ofUnit.get(p)!));
  const tacksOf = new Map<number, { tri: number[]; lift?: boolean }[]>();
  for (const tk of model.tacks ?? []) (tacksOf.get(tk.particle) ?? tacksOf.set(tk.particle, []).get(tk.particle)!).push(tk);
  const stitchOf = new Map<number, number[]>();
  for (let s = 0; s < model.stitches.length; s += 2) {
    const a = model.stitches[s], b = model.stitches[s + 1];
    (stitchOf.get(a) ?? stitchOf.set(a, []).get(a)!).push(b);
    (stitchOf.get(b) ?? stitchOf.set(b, []).get(b)!).push(a);
  }
  // Each panel outline edge's line, by its two particles.
  const lineOf = new Map<string, string>();
  const key = (a: number, b: number) => (a < b ? `${a},${b}` : `${b},${a}`);
  for (const g of model.groups) {
    const f = g.flat;
    if (!f?.edges || f.source) continue;
    const m = f.outline.length;
    for (let k = 0; k < m; k++) { const ln = f.edges[k]?.line; if (ln) lineOf.set(key(g.particles[f.outline[k]], g.particles[f.outline[(k + 1) % m]]), ln); }
  }
  const x = (p: number) => [model.x0[3 * p], model.x0[3 * p + 1], model.x0[3 * p + 2]];
  const settings = garmentSettings(draft);
  const sculpt = sculptField(draft.sculpt, form);
  const used = new Set((draft.attached ?? []).map((a) => a.name));
  const made: GarmentAttachment[] = [];
  const nameOf = new Map<Unit, string>();
  for (const u of taken) { let nm = u.name, k = 2; while (used.has(nm)) nm = `${u.name}_${k++}`; used.add(nm); nameOf.set(u, nm); }
  for (const u of taken) {
    const n = u.outline.length;
    if (n < 3) continue;
    const part = u.particles;
    // Where each outline point is sewn on, and the garment's points it is sewn at.
    const at = new Map<number, number[]>();
    const sewnAt = (k: number): number[] => {
      if (at.has(k)) return at.get(k)!;
      const p = part[u.outline[k]], out: number[] = [];
      if (!takenParticles.has(p) && host(p)) out.push(p);
      for (const tk of tacksOf.get(p) ?? []) if (!tk.lift && tk.tri.every(host)) out.push(...tk.tri);
      for (const q of stitchOf.get(p) ?? []) if (host(q)) out.push(q);
      at.set(k, out);
      return out;
    };
    const sewnRuns = runsWhere(n, (k) => sewnAt(k).length > 0).filter(([a, b]) => a !== b);
    const [sewn, ...tacked] = sewnRuns;
    // The line it is sewn along, if its sewn side lies on one: the panels' edges between the points it is sewn at.
    let along: string | undefined;
    if (sewn) {
      const pts = new Set<number>();
      for (let k = sewn[0]; ; k = (k + 1) % n) { sewnAt(k).forEach((p) => pts.add(p)); if (k === sewn[1]) break; }
      const votes = new Map<string, number>();
      for (const [kk, ln] of lineOf) { const [a, b] = kk.split(',').map(Number); if (pts.has(a) && pts.has(b)) votes.set(ln, (votes.get(ln) ?? 0) + 1); }
      const best = [...votes].sort((a, b) => b[1] - a[1])[0];
      if (best && best[1] >= 2) along = best[0];
    }
    // Its own stretches sewn to each other, and to the other pieces coming off with it.
    const joins: NonNullable<GarmentAttachment['joins']> = [];
    const outlineAt = (v: Unit) => new Map(v.outline.map((l, k) => [v.particles[l], k]));
    for (const v of taken) {
      // Each join once: from the piece whose name comes first.
      if (v !== u && nameOf.get(v)! < nameOf.get(u)!) continue;
      const theirs = outlineAt(v);
      const pair = (k: number): number | undefined => {
        const p = part[u.outline[k]];
        if (v !== u && theirs.has(p)) return theirs.get(p);
        for (const q of stitchOf.get(p) ?? []) if (theirs.has(q) && (v !== u || q !== p)) return theirs.get(q);
        return undefined;
      };
      for (const [a, b] of runsWhere(n, (k) => pair(k) !== undefined)) {
        if (a === b) continue;
        const ja = pair(a)!, jb = pair(b)!, m = v.outline.length;
        if (ja === jb || (v === u && (ja === a || jb === b))) continue;
        // Paired the way round they run: on along theirs, or back.
        const mid = (a + Math.floor(((b - a + n) % n) / 2)) % n, jm = pair(mid);
        const forward = jm === undefined || (jm - ja + m) % m <= (jb - ja + m) % m;
        joins.push({ a: [a, b], b: forward ? [ja, jb] : [jb, ja], ...(forward ? {} : { reversed: true }), ...(v !== u ? { with: nameOf.get(v)! } : {}) });
      }
    }
    // Pressed or set in shape: any bend inside it resting off flat.
    const own = new Set(part);
    let pressed = false;
    for (let q = 0; q < model.bendRest.length && !pressed; q++) {
      if (Math.abs(model.bendRest[q]) > 1e-6 && [0, 1, 2, 3].every((j) => own.has(model.bends[4 * q + j]))) pressed = true;
    }
    const lies = part.some((p) => (tacksOf.get(p) ?? []).some((tk) => tk.lift));
    const g = u.group, inGroup = new Map(u.inGroup.map((l, i) => [l, i]));
    const trims = (g.trims ?? []).filter((t) => inGroup.has(t.particle)).map((t) => ({ kind: t.kind, at: u.uv[inGroup.get(t.particle)!].map((v) => Math.round(v * 1e4) / 1e4) as [number, number], size: t.size, rgba: t.rgba }));
    const entry = entryOf(draft, u.source);
    // Its own triangles, by its own points (a lapel's inside its front's group).
    const localTris: number[] = [];
    for (let t = 0; t < g.tris.length; t += 3) {
      const tri = [g.tris[t], g.tris[t + 1], g.tris[t + 2]].map((l) => inGroup.get(l));
      if (tri.every((v) => v !== undefined)) localTris.push(...(tri as number[]));
    }
    const kept = wornSamples(u.uv, part.map(x), u.outline, toForm, 400, localTris);
    const ownColour = g.tint === undefined || g.tint !== 1;
    made.push({
      name: nameOf.get(u)!,
      // Its outline the samples' first points, exactly: built on its own mesh while it is unchanged.
      outline: kept.samples.slice(0, n).map((q) => [q[0], q[1]] as [number, number]),
      sewn: sewn ?? [0, 0],
      ...(along ? { along } : {}),
      ...(tacked.length ? { tacked } : {}),
      // Kept as it would be unsculpted: the garment's sculpting pushes it out again as it is built.
      worn: sculpt.most ? sculptWorn(kept.samples, sculpt.at, -1) : kept.samples,
      ...(kept.tris ? { wornTris: kept.tris } : {}),
      ...(lies ? { lies: true } : {}),
      ...(pressed ? { pressed: true } : {}),
      ...(joins.length ? { joins } : {}),
      ...(g.material !== settings.material ? { material: g.material } : {}),
      ...(entry?.materialOverrides ? { materialOverrides: entry.materialOverrides as GarmentAttachment['materialOverrides'] } : {}),
      ...(ownColour && u.group.flat?.source ? { rgba: g.rgba.slice() } : {}),
      ...(g.pattern ? { pattern: g.pattern } : {}),
      ...(trims.length ? { trims } : {}),
    });
  }
  // Taken off the draft, the list entries last first; what an entry cut into the garment stays cut (lapels' roll lines).
  let next: GarmentDraft = { ...draft };
  const cuts = sources.includes('lapels') ? lapelDraftCuts(draft, form, layer).map((c) => ({ ...c, name: 'roll' })) : [];
  for (const src of sources) next = withoutSource(next, src);
  if (sources.includes('beltLoops') && next.belt && draft.beltLoops === undefined) next = { ...next, beltLoops: false };
  for (const k of ['pockets', 'trims', 'straps', 'motifs'] as const) if (Array.isArray(next[k])) next = { ...next, [k]: (next[k] as unknown[]).filter((v) => v !== undefined) };
  if (next.pockets && !next.pockets.length) delete next.pockets;
  if (next.straps && !next.straps.length) delete next.straps;
  if (next.motifs && !next.motifs.length) delete next.motifs;
  if (cuts.length) next = { ...next, cuts: [...(next.cuts ?? []), ...cuts] };
  next = { ...next, attached: [...(next.attached ?? []), ...made] };
  return { draft: next, pieces: made.map((a) => a.name), sources };
}

/**
 * The draft with the darts its plan gives itself (bust, sleeve cap, elbow)
 * listed in its own `darts`, where each is edited like any other: those
 * `names` picks, or all. The plan then leaves its own out (one of the
 * draft's already shapes there).
 */
export function detachDarts(draft: GarmentDraft, form: BodyFormMeasurements, layer = 0, names?: string[], fabric?: Pick<ClothMaterial, 'give' | 'easeIn'>): { draft: GarmentDraft; darts: string[] } {
  const auto = garmentPlan(draft, form, layer, fabric).autoDarts ?? [];
  const picks = (d: GarmentDart) => !names || names.some((n) => d.name === n || (d.mirror && (n === `${d.name}L` || n === `${d.name}R`)));
  const take = auto.filter(picks);
  if (!take.length) throw new Error(names ? `No dart of the plan's is named ${names.join(', ')} (its darts: ${auto.map((d) => d.name).join(', ') || 'none'}).` : 'The plan gives this garment no darts of its own to detach.');
  const own = Array.isArray(draft.darts) ? draft.darts : [];
  return { draft: { ...draft, darts: [...own, ...take.map((d) => structuredClone(d))] }, darts: take.map((d) => d.name) };
}

/**
 * The draft with the inserts its plan gives itself (a woven cut-on sleeve's
 * gussets) listed in its own `inserts`, each edited like any other: those
 * `names` picks, or all. One of the draft's of the same name replaces the plan's.
 */
export function detachInserts(draft: GarmentDraft, form: BodyFormMeasurements, layer = 0, names?: string[], fabric?: Pick<ClothMaterial, 'give' | 'easeIn'>): { draft: GarmentDraft; inserts: string[] } {
  const auto = garmentPlan(draft, form, layer, fabric).autoInserts ?? [];
  const take = auto.filter((a: GarmentInsert) => !names || names.includes(a.name));
  if (!take.length) throw new Error(names ? `No insert of the plan's is named ${names.join(', ')} (its inserts: ${auto.map((a) => a.name).join(', ') || 'none'}).` : 'The plan gives this garment no inserts of its own to detach.');
  const own = Array.isArray(draft.inserts) ? draft.inserts.filter((o) => !take.some((t) => t.name === o.name)) : [];
  return { draft: { ...draft, inserts: [...own, ...take.map((a) => structuredClone(a))] }, inserts: take.map((a) => a.name) };
}

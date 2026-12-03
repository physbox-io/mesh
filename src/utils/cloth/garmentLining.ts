/**
 * A garment's lining and facings, drafted from its shell as a tailor drafts
 * them from the pattern: every body panel again, in the lining's fabric, cut
 * back from the faced lines (an opening, the neckline) by the facing's width
 * and from the other open edges (the hem, the cuffs) by their turn-up; and a
 * facing in the garment's own fabric along each faced line, out to that
 * width. The lining is sewn to the facings where they meet and to the shell's
 * turn-ups, so nothing of it shows at an opening.
 *
 * How far each shell point is from those lines is measured along the shell
 * (shortest paths over its mesh), and each panel's flat piece is cut along the
 * level lines of that distance: exact edges, not the mesh's stair steps. A
 * point where two pieces meet (a lining's side seam, a facing's shoulder, the
 * line where facing and lining are sewn) has one key, so the cloth model makes
 * it one particle and the pieces are sewn there; its id is the shell point's
 * (or one of its own, past them), so the pattern's notches match.
 *
 * Pure: shell and flat pieces in, pieces out, in the garment's frame (Z up,
 * metres). clothModel places them, a little inside the shell, and holds them.
 */

import type { FlatPiece } from './garmentFlatten';
import type { FlatEdge } from './patternEdges';
import { linePicks } from './clothNames';
import { untangle, type HostMesh } from './attachedFit';

/**
 * How far inside the shell a lining starts, metres, for a cloth `t` thick:
 * clear of the shell and of a facing held inside it (tacked `t` in), past
 * self-contact's gap (clothSelf clothLayerGap) from both: t + 2 mm beyond
 * the facing is more than that gap for any fabric. No deeper: a lining is
 * stood in along the shell's normals, and where the shell turns tightly (an
 * underarm) a lining stood in further crosses it. Stood in at
 * 2 clothLayerGap(t) + 2 mm (4 mm for a fabric under 1 mm), a done-up
 * jacket's lining started with 100 crossings at the underarm.
 */
export const liningStart = (t: number) => 2 * t + 0.002;
/** How much further off the body a lined shell stands, to leave the lining its room. */
export const liningRoom = (t: number) => liningStart(t) + t / 2;

/** Whether a lining's facings run along a line (`open`: an open seam), `faced` the lines asked for: unset, every opening and the top. */
export const isFaced = (name: string, open: boolean, faced?: string[]) => (faced ? faced.some((f) => linePicks(name, f)) : open || linePicks(name, 'top') || name === 'opening');

export interface LiningShell {
  points: number[][];
  tris: number[];
  seams: { name: string; path: number[]; open?: boolean }[];
  edges: { name: string; path: number[] }[];
  panels: { name: string }[];
  girth?: number[];
  /** How much longer than modelled the cloth along a shell edge is cut, by its two points (a pattern piece redrawn): distances from the lines are measured on the cloth as cut. */
  stretchOf?: (a: number, b: number) => number;
}

export interface LiningOptions {
  /** Facing width, metres; 0 for none. */
  facing: number;
  /** Lines faced; unset: every open seam and the top (neckline or band). */
  faced?: string[];
  /** Turn-up of every other open edge, metres. */
  turnUp: number;
  /** Lining less round than the shell, metres of circumference. */
  ease: number;
  /** Jump pleat at a turn-up (pattern only), metres. */
  jump: number;
}

export interface LiningPiece {
  name: string;
  role: 'lining' | 'facing';
  /** The shell panel it is cut from. */
  panel: number;
  uv: [number, number][];
  tris: number[];
  outline: number[];
  /** Where each point lies on the shell (garment frame), and the shell's outward normal there. */
  at: number[][];
  normal: number[][];
  /**
   * How much further than its depth a point stands in along its normal, to
   * lie that deep inside every face of the shell round it: 1 where the shell
   * is flat, more at a crease (an underarm, where sleeve and side meet at a
   * seam), mitred as a cutting line's corner is (to MITRE_LIMIT).
   */
  inset: number[];
  /** Points with one key are one particle: sewn. */
  keys: string[];
  /** Each point's id for the pattern: its shell point, or one past them of its own. */
  ids: number[];
  /** Held to the shell where it lies (a facing all over; a lining along its edge). */
  tacked: boolean[];
  /** Where on the shell each point is cut from: between shell points a and b, `t` of the way (a point of the shell's own: a = b, t 0). */
  src: [number, number, number][];
  edges: FlatEdge[];
  strain95: number;
  /** The piece it is the mirror image of, cut as a pair. */
  mirror?: string;
}

/** An edge of a shell panel's piece the lining or a facing is sewn to: by its shell points, or every edge of the panel on a line. */
export interface ShellJoin { panel: number; pair?: [number, number]; line?: string; to: string }

export interface LiningResult { pieces: LiningPiece[]; joins: ShellJoin[] }

const ekey = (a: number, b: number) => (a < b ? `${a},${b}` : `${b},${a}`);

/** Shortest distance along the shell's edges from `sources` to each point, and the name of the source line it came from. */
function distances(points: number[][], tris: number[], sources: Map<number, string>, stretchOf?: (a: number, b: number) => number): { d: Float64Array; from: string[] } {
  const n = points.length, d = new Float64Array(n).fill(Infinity), from: string[] = new Array(n).fill('');
  if (!sources.size) return { d, from };
  const nbr: number[][] = Array.from({ length: n }, () => []);
  const seen = new Set<string>();
  for (let t = 0; t < tris.length; t += 3) for (let e = 0; e < 3; e++) {
    const a = tris[t + e], b = tris[t + ((e + 1) % 3)], k = ekey(a, b);
    if (seen.has(k)) continue;
    seen.add(k); nbr[a].push(b); nbr[b].push(a);
  }
  // A binary heap of (distance, point).
  const hd: number[] = [], hp: number[] = [];
  const push = (dist: number, p: number) => {
    let i = hd.length; hd.push(dist); hp.push(p);
    while (i > 0) { const j = (i - 1) >> 1; if (hd[j] <= hd[i]) break; [hd[i], hd[j]] = [hd[j], hd[i]]; [hp[i], hp[j]] = [hp[j], hp[i]]; i = j; }
  };
  const pop = () => {
    const top = hp[0], last = hd.length - 1;
    hd[0] = hd[last]; hp[0] = hp[last]; hd.pop(); hp.pop();
    for (let i = 0; ;) {
      const l = 2 * i + 1, r = l + 1; let m = i;
      if (l < hd.length && hd[l] < hd[m]) m = l;
      if (r < hd.length && hd[r] < hd[m]) m = r;
      if (m === i) break;
      [hd[i], hd[m]] = [hd[m], hd[i]]; [hp[i], hp[m]] = [hp[m], hp[i]]; i = m;
    }
    return top;
  };
  for (const [p, name] of sources) { d[p] = 0; from[p] = name; push(0, p); }
  while (hd.length) {
    const dist = hd[0], u = pop();
    if (dist > d[u]) continue;
    const pu = points[u];
    for (const v of nbr[u]) {
      const pv = points[v], nd = dist + Math.hypot(pu[0] - pv[0], pu[1] - pv[1], pu[2] - pv[2]) * (stretchOf ? stretchOf(u, v) : 1);
      if (nd < d[v]) { d[v] = nd; from[v] = from[u]; push(nd, v); }
    }
  }
  return { d, from };
}

/** A point of a cut piece: a point of the flat piece, or one on the edge between two, `t` of the way. */
type CutPoint = { a: number; b: number; t: number };

/** The polygon of triangle (corners local points) where `f >= 0`, Sutherland-Hodgman. */
function clipTri(c: number[], f: (l: number) => number): CutPoint[] {
  const out: CutPoint[] = [];
  for (let i = 0; i < 3; i++) {
    const p = c[i], q = c[(i + 1) % 3], fp = f(p), fq = f(q);
    if (fp >= 0) out.push({ a: p, b: p, t: 0 });
    if ((fp > 0 && fq < 0) || (fp < 0 && fq > 0)) out.push({ a: p, b: q, t: fp / (fp - fq) });
  }
  return out;
}

/**
 * The lining and facings of `shell`, cut from its panels' flat pieces
 * `flats` (unspread: on the shell's points). `keyOf` names a panel's point
 * as a particle (a point on an open seam is one per side of it).
 */
export function liningPieces(shell: LiningShell, flats: FlatPiece[], keyOf: (panel: number, local: number) => string, o: LiningOptions, mirrorOf?: Map<number, number>): LiningResult {
  const { points, tris } = shell;
  // The faced lines and the turned-up ones, as sources of the distances.
  const facedLine = (name: string, open: boolean) => isFaced(name, open, o.faced);
  const facedSrc = new Map<number, string>(), turnSrc = new Map<number, string>();
  const lineOf = new Map<string, { name: string; sewn: boolean; open: boolean }>();
  for (const sm of shell.seams) {
    for (let i = 1; i < sm.path.length; i++) {
      const k = ekey(sm.path[i - 1], sm.path[i]);
      if (!lineOf.get(k)?.sewn) lineOf.set(k, { name: sm.name, sewn: !sm.open, open: !!sm.open });
    }
    if (!sm.open) continue;
    for (const p of sm.path) (facedLine(sm.name, true) ? facedSrc : turnSrc).set(p, sm.name);
  }
  for (const e of shell.edges) {
    for (let i = 1; i < e.path.length; i++) { const k = ekey(e.path[i - 1], e.path[i]); if (!lineOf.has(k)) lineOf.set(k, { name: e.name, sewn: false, open: false }); }
    for (const p of e.path) (facedLine(e.name, false) ? facedSrc : turnSrc).set(p, e.name);
  }
  // A point on a faced line and a turned one (the corner of a front and its hem) is faced.
  for (const p of facedSrc.keys()) turnSrc.delete(p);
  const F = Math.max(0, o.facing), H = Math.max(0, o.turnUp);
  const DF = distances(points, tris, facedSrc, shell.stretchOf), DH = distances(points, tris, turnSrc, shell.stretchOf);
  // Each point's mean edge length, to snap a level line onto a point it passes near (no slivers).
  const near = new Float64Array(points.length), cnt = new Float64Array(points.length);
  for (let t = 0; t < tris.length; t += 3) for (let e = 0; e < 3; e++) {
    const a = tris[t + e], b = tris[t + ((e + 1) % 3)], pa = points[a], pb = points[b], l = Math.hypot(pa[0] - pb[0], pa[1] - pb[1], pa[2] - pb[2]);
    near[a] += l; cnt[a]++; near[b] += l; cnt[b]++;
  }
  const snap = (v: number, g: number) => (Math.abs(v) < 0.2 * (near[g] / Math.max(1, cnt[g])) ? 0 : v);
  const fTerm = (g: number) => (facedSrc.size ? snap(DF.d[g] - F, g) : Infinity);
  const hTerm = (g: number) => (turnSrc.size ? snap(DH.d[g] - H, g) : Infinity);
  const liningF = (g: number) => Math.min(fTerm(g), hTerm(g));
  const facingF = (g: number) => -fTerm(g);

  const ownIds = new Map<string, number>();
  const idOf = (key: string, g: number) => {
    if (g >= 0) return g;
    let id = ownIds.get(key);
    if (id === undefined) { id = points.length + ownIds.size; ownIds.set(key, id); }
    return id;
  };

  interface Cut { panel: number; role: 'lining' | 'facing'; uv: [number, number][]; tris: number[]; at: number[][]; normal: number[][]; inset: number[]; keys: string[]; ids: number[]; on: boolean[]; shellOf: number[]; hTermOf: number[]; fTermOf: number[]; from: string[]; src: [number, number, number][] }
  const { normals, insets } = vertexNormals(points, tris);
  const cuts: Cut[] = [];
  flats.forEach((flat, k) => {
    const girth = shell.girth;
    const meanGirth = girth ? flat.points.reduce((s, g) => s + (girth[g] ?? 0), 0) / Math.max(1, flat.points.length) : 0;
    const uScale = meanGirth > 0 ? Math.max(0.85, Math.min(1, 1 - o.ease / meanGirth)) : 1;
    const uMid = flat.uv.reduce((s, q) => s + q[0], 0) / Math.max(1, flat.uv.length);
    for (const role of ['lining', 'facing'] as const) {
      if (role === 'facing' && (F <= 0 || !facedSrc.size)) continue;
      const f = role === 'lining' ? liningF : facingF;
      const fl = (l: number) => f(flat.points[l]);
      const local = new Map<string, number>();
      const cut: Cut = { panel: k, role, uv: [], tris: [], at: [], normal: [], inset: [], keys: [], ids: [], on: [], shellOf: [], hTermOf: [], fTermOf: [], from: [], src: [] };
      const vertex = (cp: CutPoint) => {
        let { a, b, t } = cp;
        if (t <= 1e-9) b = a;
        if (t >= 1 - 1e-9) { a = b; t = 0; }
        // One point of the piece per point of its flat (the two sides of a seam sewn to itself stay two), one particle per shell place.
        if (a !== b && a > b) { [a, b] = [b, a]; t = 1 - t; }
        const here = a === b ? `${a}` : `${a}~${b}@${t.toFixed(5)}`;
        const have = local.get(here);
        if (have !== undefined) return have;
        let ka = keyOf(k, a), kb = keyOf(k, b), tk = t;
        if (a !== b && ka > kb) { [ka, kb] = [kb, ka]; tk = 1 - t; }
        const key = a === b ? ka : `${ka}~${kb}@${tk.toFixed(5)}`;
        const ga = flat.points[a], gb = flat.points[b];
        const mix = (p: number[], q: number[]) => p.map((v, c) => v + (q[c] - v) * t);
        const [ua, va] = flat.uv[a], [ub, vb] = flat.uv[b];
        const u = ua + (ub - ua) * t;
        cut.uv.push([uMid + (u - uMid) * (role === 'lining' ? uScale : 1), va + (vb - va) * t]);
        cut.at.push(mix(points[ga], points[gb]));
        const n = mix(normals[ga], normals[gb]), nl = Math.hypot(n[0], n[1], n[2]) || 1;
        cut.normal.push([n[0] / nl, n[1] / nl, n[2] / nl]);
        cut.inset.push(insets[ga] + (insets[gb] - insets[ga]) * t);
        cut.keys.push(key);
        cut.ids.push(idOf(key, a === b ? ga : -1));
        const fv = a === b ? f(ga) : 0;
        cut.on.push(fv === 0);
        cut.shellOf.push(a === b ? ga : -1);
        cut.src.push([ga, gb, a === b ? 0 : t]);
        const lerp = (fn: (g: number) => number) => { const x = fn(ga), y = fn(gb); return Number.isFinite(x) && Number.isFinite(y) ? x + (y - x) * t : Math.min(x, y); };
        cut.hTermOf.push(lerp(hTerm));
        cut.fTermOf.push(lerp(fTerm));
        cut.from.push((t < 0.5 ? DH.from[ga] : DH.from[gb]) || DH.from[ga] || DH.from[gb]);
        local.set(here, cut.keys.length - 1);
        return cut.keys.length - 1;
      };
      for (let t = 0; t < flat.tris.length; t += 3) {
        const c = [flat.tris[t], flat.tris[t + 1], flat.tris[t + 2]];
        const poly = clipTri(c, fl);
        if (poly.length < 3) continue;
        const vs = poly.map(vertex);
        for (let i = 1; i + 1 < vs.length; i++) {
          const tri = [vs[0], vs[i], vs[i + 1]];
          if (new Set(tri).size < 3) continue;
          const [p, q, r] = tri.map((v) => cut.uv[v]);
          if (Math.abs((q[0] - p[0]) * (r[1] - p[1]) - (r[0] - p[0]) * (q[1] - p[1])) < 1e-10) continue;
          cut.tris.push(...tri);
        }
      }
      if (cut.tris.length) cuts.push(cut);
    }
  });

  // Each cut split into its islands, each a piece.
  const pieces: LiningPiece[] = [];
  const pieceTermOf: { hTerm: number[]; fTerm: number[]; from: string[]; shellOf: number[] }[] = [];
  for (const cut of cuts) {
    const nt = cut.tris.length / 3, parent = Int32Array.from({ length: nt }, (_, i) => i);
    const find = (i: number): number => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
    const byEdge = new Map<string, number>();
    for (let t = 0; t < nt; t++) for (let e = 0; e < 3; e++) {
      const k = ekey(cut.tris[3 * t + e], cut.tris[3 * t + ((e + 1) % 3)]), o2 = byEdge.get(k);
      if (o2 === undefined) byEdge.set(k, t); else parent[find(t)] = find(o2);
    }
    const islands = new Map<number, number[]>();
    for (let t = 0; t < nt; t++) { const r = find(t); (islands.get(r) ?? islands.set(r, []).get(r)!).push(t); }
    const area = (ts: number[]) => ts.reduce((s, t) => {
      const [p, q, r] = [0, 1, 2].map((c) => cut.uv[cut.tris[3 * t + c]]);
      return s + Math.abs((q[0] - p[0]) * (r[1] - p[1]) - (r[0] - p[0]) * (q[1] - p[1])) / 2;
    }, 0);
    const list = [...islands.values()].filter((ts) => area(ts) > 2e-4).sort((a, b) => area(b) - area(a));
    list.forEach((ts, i) => {
      const map = new Map<number, number>(), keep: number[] = [];
      const piece: LiningPiece = {
        name: `${cut.role}_${shell.panels[cut.panel].name}${i ? `_${i + 1}` : ''}`, role: cut.role, panel: cut.panel,
        uv: [], tris: [], outline: [], at: [], normal: [], inset: [], keys: [], ids: [], tacked: [], src: [], edges: [], strain95: flats[cut.panel].strain95,
      };
      const terms = { hTerm: [] as number[], fTerm: [] as number[], from: [] as string[], shellOf: [] as number[] };
      const lv = (v: number) => {
        let m = map.get(v);
        if (m === undefined) {
          m = piece.uv.length; map.set(v, m); keep.push(v);
          piece.uv.push(cut.uv[v]); piece.at.push(cut.at[v]); piece.normal.push(cut.normal[v]); piece.inset.push(cut.inset[v]); piece.keys.push(cut.keys[v]); piece.ids.push(cut.ids[v]);
          piece.tacked.push(cut.role === 'facing' || cut.on[v]);
          piece.src.push(cut.src[v]);
          terms.hTerm.push(cut.hTermOf[v]); terms.fTerm.push(cut.fTermOf[v]); terms.from.push(cut.from[v]); terms.shellOf.push(cut.shellOf[v]);
        }
        return m;
      };
      for (const t of ts) {
        const tri = [0, 1, 2].map((c) => lv(cut.tris[3 * t + c]));
        // Wound to face out, as the shell is: the triangle's normal along the shell's there.
        const [A, B, C] = tri.map((v) => piece.at[v]);
        const u = [B[0] - A[0], B[1] - A[1], B[2] - A[2]], w = [C[0] - A[0], C[1] - A[1], C[2] - A[2]];
        const nn = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]];
        const sn = tri.reduce((s, v) => [s[0] + piece.normal[v][0], s[1] + piece.normal[v][1], s[2] + piece.normal[v][2]], [0, 0, 0]);
        if (nn[0] * sn[0] + nn[1] * sn[1] + nn[2] * sn[2] < 0) [tri[1], tri[2]] = [tri[2], tri[1]];
        piece.tris.push(...tri);
      }
      piece.outline = outlineOf(piece.tris, piece.uv);
      pieces.push(piece);
      pieceTermOf.push(terms);
    });
  }

  // Which pieces hold each edge (by its points' keys), to say what each edge is sewn to.
  const holders = new Map<string, Set<number>>();
  pieces.forEach((p, pi) => {
    for (let t = 0; t < p.tris.length; t += 3) for (let e = 0; e < 3; e++) {
      const kk = keyPair(p.keys[p.tris[t + e]], p.keys[p.tris[t + ((e + 1) % 3)]]);
      (holders.get(kk) ?? holders.set(kk, new Set()).get(kk)!).add(pi);
    }
  });
  const joins: ShellJoin[] = [];
  const panelName = (k: number) => shell.panels[k].name;
  pieces.forEach((p, pi) => {
    const m = p.outline.length, terms = pieceTermOf[pi];
    const others = (a: number, b: number, role: LiningPiece['role']) => [...(holders.get(keyPair(p.keys[a], p.keys[b])) ?? [])].filter((q) => q !== pi && pieces[q].role === role).map((q) => pieces[q].name);
    const samePanel = (role: LiningPiece['role']) => pieces.filter((q) => q.panel === p.panel && q.role === role).map((q) => q.name);
    p.edges = p.outline.map((a, k) => {
      const b = p.outline[(k + 1) % m];
      const ga = terms.shellOf[a], gb = terms.shellOf[b];
      const ln = ga >= 0 && gb >= 0 ? lineOf.get(ekey(ga, gb)) : undefined;
      if (ln?.sewn) {
        const to = [...(holders.get(keyPair(p.keys[a], p.keys[b])) ?? [])].filter((q) => pieces[q].role === p.role).map((q) => pieces[q].name).filter((nm, i2, arr) => arr.indexOf(nm) === i2);
        const other = to.filter((nm) => nm !== p.name);
        return { line: ln.name, sewn: true, to: other.length ? other : [p.name] };
      }
      if (ln) {
        // On an edge of the shell: a facing's along its faced line (or turned up with a hem), a lining's with no facing or turn-up there; sewn to the shell along it.
        joins.push({ panel: p.panel, pair: [ga, gb], to: p.name });
        const turned = p.role === 'lining' && !facedSrc.has(ga) && o.jump > 0;
        return { line: ln.name, sewn: true, to: [panelName(p.panel)], ...(turned ? { extra: o.jump } : {}) };
      }
      // Along the cut: where facing and lining meet, or a lining's edge on a turn-up.
      const fT = (terms.fTerm[a] + terms.fTerm[b]) / 2, hT = (terms.hTerm[a] + terms.hTerm[b]) / 2;
      if (p.role === 'facing' || fT <= hT) {
        const role = p.role === 'facing' ? 'lining' : 'facing';
        const to = others(a, b, role);
        const list = to.length ? to : samePanel(role);
        return list.length ? { line: 'facing', sewn: true, to: list } : { line: 'facing', sewn: false };
      }
      const line = terms.from[a] || terms.from[b] || 'hem';
      joins.push({ panel: p.panel, line, to: p.name });
      return { line, sewn: true, to: [panelName(p.panel)], ...(o.jump > 0 ? { extra: o.jump } : {}) };
    });
  });
  // Cut as a pair where their panels are.
  if (mirrorOf) {
    for (const p of pieces) {
      const j = mirrorOf.get(p.panel);
      if (j === undefined) continue;
      const mate = pieces.filter((q) => q.panel === j && q.role === p.role);
      const mine = pieces.filter((q) => q.panel === p.panel && q.role === p.role);
      if (mate.length === 1 && mine.length === 1 && mate[0].uv.length === p.uv.length) p.mirror = mate[0].name;
    }
  }
  // Along a faced line by its points first; a turn-up's whole line takes what is left.
  joins.sort((a, b) => (a.pair ? 0 : 1) - (b.pair ? 0 : 1));
  return { pieces, joins };
}

const keyPair = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);

/** A mitred stand-in no further than this many times its depth, as a cutting line's corners are (patternGeometry offsetEdges). */
const MITRE_LIMIT = 2;

/**
 * Each point's outward normal from its triangles (wound outward), weighted by
 * the angle each makes there; and how far along it a point stands in, per
 * metre of depth, to be that deep inside every one of its triangles' planes
 * (1 / the least cosine between them and the normal, mitred to MITRE_LIMIT).
 * Weighted by area, one long triangle of a side panel outweighed a sleeve's
 * small ones at the underarm, where the two meet at a seam: the normal lay
 * along the side's, and a lining stood in along it at the seam lay outside
 * the sleeve (a done-up jacket's lining started crossing the shell there).
 */
function vertexNormals(points: number[][], tris: number[]): { normals: number[][]; insets: number[] } {
  const n = points.map(() => [0, 0, 0]);
  const faces: number[][] = [], star: number[][] = points.map(() => []);
  for (let t = 0; t < tris.length; t += 3) {
    const [a, b, c] = [tris[t], tris[t + 1], tris[t + 2]];
    const u = [points[b][0] - points[a][0], points[b][1] - points[a][1], points[b][2] - points[a][2]], v = [points[c][0] - points[a][0], points[c][1] - points[a][1], points[c][2] - points[a][2]];
    const f = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]], fl = Math.hypot(f[0], f[1], f[2]);
    if (fl < 1e-14) continue;
    const fn = [f[0] / fl, f[1] / fl, f[2] / fl];
    faces.push(fn);
    for (const [i, j, k] of [[a, b, c], [b, c, a], [c, a, b]]) {
      const e1 = [points[j][0] - points[i][0], points[j][1] - points[i][1], points[j][2] - points[i][2]], e2 = [points[k][0] - points[i][0], points[k][1] - points[i][1], points[k][2] - points[i][2]];
      const l1 = Math.hypot(e1[0], e1[1], e1[2]), l2 = Math.hypot(e2[0], e2[1], e2[2]);
      if (l1 < 1e-14 || l2 < 1e-14) continue;
      const ang = Math.acos(Math.max(-1, Math.min(1, (e1[0] * e2[0] + e1[1] * e2[1] + e1[2] * e2[2]) / (l1 * l2))));
      for (let q = 0; q < 3; q++) n[i][q] += ang * fn[q];
      star[i].push(faces.length - 1);
    }
  }
  const normals = n.map((q) => { const l = Math.hypot(q[0], q[1], q[2]) || 1; return [q[0] / l, q[1] / l, q[2] / l]; });
  const insets = normals.map((q, i) => {
    let least = 1;
    for (const f of star[i]) least = Math.min(least, q[0] * faces[f][0] + q[1] * faces[f][1] + q[2] * faces[f][2]);
    return least > 1 / MITRE_LIMIT ? 1 / least : MITRE_LIMIT;
  });
  return { normals, insets };
}

/** The longest loop of a mesh's boundary edges, in order round it, anticlockwise flat. */
function outlineOf(tris: number[], uv: [number, number][]): number[] {
  const count = new Map<string, number>();
  for (let t = 0; t < tris.length; t += 3) for (let e = 0; e < 3; e++) {
    const k = ekey(tris[t + e], tris[t + ((e + 1) % 3)]);
    count.set(k, (count.get(k) ?? 0) + 1);
  }
  const next = new Map<number, number[]>();
  for (let t = 0; t < tris.length; t += 3) for (let e = 0; e < 3; e++) {
    const a = tris[t + e], b = tris[t + ((e + 1) % 3)];
    if (count.get(ekey(a, b)) === 1) (next.get(a) ?? next.set(a, []).get(a)!).push(b);
  }
  const used = new Set<string>();
  let best: number[] = [], bestA = -1;
  for (const start of next.keys()) {
    for (const first of next.get(start)!) {
      if (used.has(`${start},${first}`)) continue;
      const loop = [start];
      used.add(`${start},${first}`);
      let cur = first;
      while (cur !== start && loop.length <= tris.length) {
        loop.push(cur);
        const nx = (next.get(cur) ?? []).find((q) => !used.has(`${cur},${q}`));
        if (nx === undefined) break;
        used.add(`${cur},${nx}`);
        cur = nx;
      }
      let s = 0;
      for (let i = 0; i < loop.length; i++) { const p = uv[loop[i]], q = uv[loop[(i + 1) % loop.length]]; s += p[0] * q[1] - q[0] * p[1]; }
      if (Math.abs(s) > bestA) { bestA = Math.abs(s); best = s < 0 ? [loop[0], ...loop.slice(1).reverse()] : loop; }
    }
  }
  return best;
}

/** A placed sewn-on piece (`attached.*`) to draft a lining inside when `draft.lining` is enabled. */
export interface AttachedLiningHost {
  name: string;
  /** World positions of this attached piece's local vertices. */
  points: number[][];
  /** Flat UV coordinates of this attached piece's local vertices. */
  uv: [number, number][];
  /** Coherently outward-wound local triangle indices (3 * nTris). */
  tris: number[];
  /** Boundary vertex indices in order round the piece's outline. */
  outline: number[];
  /** Solver particle indices corresponding to each local vertex. */
  particles: number[];
  /** Local vertex indices sewn (tacked or stitched) to the host garment. */
  sewn: Set<number>;
  /** Local vertex pairs stitched together on this piece (e.g. a sleeve's underarm seam). */
  selfStitches: [number, number][];
  /** Joins from a local vertex on this piece to a local vertex on another attached piece. */
  joins: { local: number; piece: string; at: number }[];
  /** Host piece's fabric thickness, metres. */
  thickness: number;
  /** Mirror mate piece name, if any. */
  mirror?: string;
  /** Grain angle in degrees, if any. */
  grain?: number;
  /** Sewn line name on the host garment, if any. */
  sewnLine?: string;
}

export interface AttachedLiningPiece {
  name: string;
  hostName: string;
  uv: [number, number][];
  tris: number[];
  outline: number[];
  /** World start positions (already offset inward inside the host attached piece). */
  start: number[][];
  /** Outward normals at each vertex. */
  normal: number[][];
  /** Exact tacks onto the host attached piece's triangles (at sewn and cut-back free edges). */
  tacks: { local: number; tri: [number, number, number]; bary: [number, number, number]; offset: number }[];
  /** Local vertex pairs stitched together on this lining piece (from host selfStitches). */
  selfStitches: [number, number][];
  /** Stitches to sibling attached lining pieces (from host joins). */
  joinTo: { local: number; piece: string; at: number }[];
  edges: FlatEdge[];
  mirror?: string;
  grain?: number;
}

/**
 * Draft lining pieces (`lining_<attachedName>`) inside each sewn-on (`attached`)
 * piece when `draft.lining` is enabled: cut back from free/open edges by
 * `turnUp` (capped so narrow pieces retain lining), offset inward along
 * shared angle-weighted normals by `liningStart(thickness)` (tacked at
 * `-thickness` along sewn and cut-back edges), and stitched across sibling
 * joins (e.g. hood crown seam, sleeve underarm seam).
 */
export function attachedLiningPieces(
  hosts: AttachedLiningHost[],
  opts: {
    turnUp: number;
    jump: number;
    /** Optional max safe inward offset from `at` along `-nrm` so the lining stays clear of the garment shell and body form. */
    maxDepthAt?: (at: number[], nrm: number[], want: number, minDep: number) => number;
    /** Optional push-out callback keeping untangled lining vertices clear of the garment shell below. */
    keepClearOfShell?: (q: number[]) => void;
    /** Optional outer garment shell mesh to keep untangled attached linings from crossing. */
    shellHost?: HostMesh;
    /** When true (composite lined shell), skip 3D untangling and tack generation — only 2D pattern data is needed. */
    patternOnly?: boolean;
  },
): AttachedLiningPiece[] {
  if (!hosts.length) return [];
  const byName = new Map(hosts.map((h, i) => [h.name, i]));

  // Union-find across all host vertices so joined seam vertices (hoodL<->hoodR, sleeve self-seam)
  // share one smooth bisector normal and mitred inset.
  const base: number[] = [];
  let totalVerts = 0;
  for (const h of hosts) { base.push(totalVerts); totalVerts += h.points.length; }
  const uf = Int32Array.from({ length: totalVerts }, (_, i) => i);
  const find = (i: number): number => { while (uf[i] !== i) { uf[i] = uf[uf[i]]; i = uf[i]; } return i; };
  const unite = (a: number, b: number) => { const ra = find(a), rb = find(b); if (ra !== rb) uf[ra] = rb; };

  const joinedVerts: Set<number>[] = hosts.map(() => new Set());
  hosts.forEach((h, hi) => {
    for (const [a, b] of h.selfStitches) {
      if (a >= 0 && a < h.points.length && b >= 0 && b < h.points.length) {
        unite(base[hi] + a, base[hi] + b);
        joinedVerts[hi].add(a);
        joinedVerts[hi].add(b);
      }
    }
    for (const j of h.joins) {
      const hj = byName.get(j.piece);
      if (hj === undefined) continue;
      const other = hosts[hj];
      if (j.local >= 0 && j.local < h.points.length && j.at >= 0 && j.at < other.points.length) {
        unite(base[hi] + j.local, base[hj] + j.at);
        joinedVerts[hi].add(j.local);
        joinedVerts[hj].add(j.at);
      }
    }
  });

  // Angle-weighted outward vertex normals and mitred insets across all hosts + merged seams.
  const nAcc = Array.from({ length: totalVerts }, () => [0, 0, 0]);
  const faces: number[][] = [];
  const star: number[][] = Array.from({ length: totalVerts }, () => []);
  hosts.forEach((h, hi) => {
    const pts = h.points;
    for (let t = 0; t < h.tris.length; t += 3) {
      const [a, b, c] = [h.tris[t], h.tris[t + 1], h.tris[t + 2]];
      const u = [pts[b][0] - pts[a][0], pts[b][1] - pts[a][1], pts[b][2] - pts[a][2]];
      const v = [pts[c][0] - pts[a][0], pts[c][1] - pts[a][1], pts[c][2] - pts[a][2]];
      const f = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
      const fl = Math.hypot(f[0], f[1], f[2]);
      if (fl < 1e-14) continue;
      const fn = [f[0] / fl, f[1] / fl, f[2] / fl];
      const fi = faces.length;
      faces.push(fn);
      for (const [i, j, k] of [[a, b, c], [b, c, a], [c, a, b]]) {
        const e1 = [pts[j][0] - pts[i][0], pts[j][1] - pts[i][1], pts[j][2] - pts[i][2]];
        const e2 = [pts[k][0] - pts[i][0], pts[k][1] - pts[i][1], pts[k][2] - pts[i][2]];
        const l1 = Math.hypot(e1[0], e1[1], e1[2]), l2 = Math.hypot(e2[0], e2[1], e2[2]);
        if (l1 < 1e-14 || l2 < 1e-14) continue;
        const ang = Math.acos(Math.max(-1, Math.min(1, (e1[0] * e2[0] + e1[1] * e2[1] + e1[2] * e2[2]) / (l1 * l2))));
        const root = find(base[hi] + i);
        for (let q = 0; q < 3; q++) nAcc[root][q] += ang * fn[q];
        star[root].push(fi);
      }
    }
  });
  const rootNormals = nAcc.map((q) => { const l = Math.hypot(q[0], q[1], q[2]) || 1; return [q[0] / l, q[1] / l, q[2] / l]; });
  const rootInsets = rootNormals.map((q, i) => {
    if (!star[i].length) return 1;
    let least = 1;
    for (const fi of star[i]) least = Math.min(least, q[0] * faces[fi][0] + q[1] * faces[fi][1] + q[2] * faces[fi][2]);
    return least > 1 / MITRE_LIMIT ? 1 / least : MITRE_LIMIT;
  });

  const pieces: AttachedLiningPiece[] = [];
  const vertMaps = new Map<string, Map<number, number>>();
  const pieceByHost = new Map<string, AttachedLiningPiece>();

  hosts.forEach((h, hi) => {
    const nv = h.points.length;
    if (nv < 3 || h.tris.length < 3) return;
    const normals = Array.from({ length: nv }, (_, l) => rootNormals[find(base[hi] + l)]);
    const insets = Array.from({ length: nv }, (_, l) => rootInsets[find(base[hi] + l)]);

    // Classify outline vertices on free/open edges (not sewn to host garment, not joined to sibling/self).
    const freeSrc = new Map<number, string>();
    const m = h.outline.length;
    for (let k = 0; k < m; k++) {
      const a = h.outline[k], b = h.outline[(k + 1) % m];
      const isSewn = h.sewn.has(a) && h.sewn.has(b);
      const isJoined = joinedVerts[hi].has(a) && joinedVerts[hi].has(b);
      if (!isSewn && !isJoined) {
        freeSrc.set(a, 'free');
        freeSrc.set(b, 'free');
      }
    }

    // Shortest-path distance on the piece's flat UV mesh from free edges.
    const uv3 = h.uv.map(([u, v]) => [u, v, 0]);
    const DF = distances(uv3, h.tris, freeSrc);
    let maxD = 0;
    for (let i = 0; i < nv; i++) if (Number.isFinite(DF.d[i]) && DF.d[i] > maxD) maxD = DF.d[i];
    const cutBack = freeSrc.size > 0 && opts.turnUp > 0 && maxD > 2.5 * Math.min(opts.turnUp, 0.015)
      ? Math.min(opts.turnUp, 0.25 * maxD)
      : 0;

    // Mean UV edge length per vertex to snap near-vertex level-set cuts (no slivers).
    const near = new Float64Array(nv), cnt = new Float64Array(nv);
    for (let t = 0; t < h.tris.length; t += 3) for (let e = 0; e < 3; e++) {
      const a = h.tris[t + e], b = h.tris[t + ((e + 1) % 3)];
      const l = Math.hypot(h.uv[a][0] - h.uv[b][0], h.uv[a][1] - h.uv[b][1]);
      near[a] += l; cnt[a]++; near[b] += l; cnt[b]++;
    }
    const fVal = (l: number) => {
      if (cutBack <= 0) return 1;
      const v = DF.d[l] - cutBack;
      return Math.abs(v) < 0.2 * (near[l] / Math.max(1, cnt[l])) ? 0 : v;
    };

    const liningDepth = Math.max(liningStart(h.thickness), 0.004);
    const localMap = new Map<string, number>();
    const uvOut: [number, number][] = [];
    const startOut: number[][] = [];
    const nrmOut: number[][] = [];
    const trisOut: number[] = [];
    const tackedFlag: boolean[] = [];
    const onSewnFlag: boolean[] = [];
    const onJoinedFlag: boolean[] = [];
    const onCutFlag: boolean[] = [];
    const tackInfo: ({ tri: [number, number, number]; hostIds: number[]; bary: [number, number, number]; offset: number } | null)[] = [];
    const hostVertOf: number[] = [];

    let clampedCount = 0;
    const vertex = (cp: CutPoint, hostTri: [number, number, number]): number => {
      let { a, b, t } = cp;
      if (t <= 1e-9) b = a;
      if (t >= 1 - 1e-9) { a = b; t = 0; }
      if (a !== b && a > b) { [a, b] = [b, a]; t = 1 - t; }
      const key = a === b ? `${a}` : `${a}~${b}@${t.toFixed(5)}`;
      const have = localMap.get(key);
      if (have !== undefined) return have;

      const idx = uvOut.length;
      localMap.set(key, idx);
      const u = h.uv[a][0] + (h.uv[b][0] - h.uv[a][0]) * t;
      const v = h.uv[a][1] + (h.uv[b][1] - h.uv[a][1]) * t;
      uvOut.push([u, v]);

      const at = [0, 1, 2].map((c) => h.points[a][c] + (h.points[b][c] - h.points[a][c]) * t);
      const nMix = [0, 1, 2].map((c) => normals[a][c] + (normals[b][c] - normals[a][c]) * t);
      const nl = Math.hypot(nMix[0], nMix[1], nMix[2]) || 1;
      const nrm = [nMix[0] / nl, nMix[1] / nl, nMix[2] / nl];
      const ins = insets[a] + (insets[b] - insets[a]) * t;

      const isSewn = a === b ? h.sewn.has(a) : (h.sewn.has(a) && h.sewn.has(b));
      const isJoined = a === b ? joinedVerts[hi].has(a) : (joinedVerts[hi].has(a) && joinedVerts[hi].has(b));
      const isCut = cutBack > 0 ? (a !== b || fVal(a) === 0) : (a === b && freeSrc.has(a));
      const isTacked = isSewn || isCut;

      const tackDep = Math.max(h.thickness, 0.002);
      const wantDep = isTacked ? tackDep : Math.min(liningDepth * ins, Math.max(liningDepth, 0.0048));
      const dep = !opts.maxDepthAt ? wantDep : opts.maxDepthAt(at, nrm, wantDep, isSewn ? Math.min(h.thickness, 0.0005) : h.thickness);
      if (dep < wantDep - 1e-5) clampedCount++;
      if (isTacked) {
        const bary: [number, number, number] = [0, 0, 0];
        if (a === b) {
          const pos = hostTri.indexOf(a);
          bary[pos >= 0 ? pos : 0] = 1;
        } else {
          const pa = hostTri.indexOf(a), pb = hostTri.indexOf(b);
          if (pa >= 0 && pb >= 0) { bary[pa] = 1 - t; bary[pb] = t; }
          else bary[0] = 1;
        }
        const [p0, p1, p2] = [h.points[hostTri[0]], h.points[hostTri[1]], h.points[hostTri[2]]];
        const eu = [p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]];
        const ev = [p2[0] - p0[0], p2[1] - p0[1], p2[2] - p0[2]];
        const fn = [eu[1] * ev[2] - eu[2] * ev[1], eu[2] * ev[0] - eu[0] * ev[2], eu[0] * ev[1] - eu[1] * ev[0]];
        const fl = Math.hypot(fn[0], fn[1], fn[2]);
        const tn = fl > 1e-12 ? [fn[0] / fl, fn[1] / fl, fn[2] / fl] : nrm;
        startOut.push([at[0] - tn[0] * dep, at[1] - tn[1] * dep, at[2] - tn[2] * dep]);
        tackInfo.push({ tri: [h.particles[hostTri[0]], h.particles[hostTri[1]], h.particles[hostTri[2]]], hostIds: a === b ? [a] : [a, b], bary, offset: -dep });
      } else {
        startOut.push([at[0] - nrm[0] * dep, at[1] - nrm[1] * dep, at[2] - nrm[2] * dep]);
        tackInfo.push(null);
      }
      nrmOut.push(nrm);
      tackedFlag.push(isTacked);
      onSewnFlag.push(isSewn);
      onJoinedFlag.push(isJoined);
      onCutFlag.push(isCut);
      hostVertOf.push(a === b ? a : -1);
      return idx;
    };

    for (let t = 0; t < h.tris.length; t += 3) {
      const c: [number, number, number] = [h.tris[t], h.tris[t + 1], h.tris[t + 2]];
      const poly = cutBack > 0 ? clipTri(c, fVal) : c.map((v) => ({ a: v, b: v, t: 0 }));
      if (poly.length < 3) continue;
      const vs = poly.map((cp) => vertex(cp, c));
      for (let i = 1; i + 1 < vs.length; i++) {
        const tri = [vs[0], vs[i], vs[i + 1]];
        if (new Set(tri).size < 3) continue;
        const [p, q, r] = tri.map((v) => uvOut[v]);
        if (Math.abs((q[0] - p[0]) * (r[1] - p[1]) - (r[0] - p[0]) * (q[1] - p[1])) < 1e-10) continue;
        // Keep outward winding matching host triangle normal.
        const [A, B, C] = tri.map((v) => startOut[v]);
        const eu = [B[0] - A[0], B[1] - A[1], B[2] - A[2]];
        const ev = [C[0] - A[0], C[1] - A[1], C[2] - A[2]];
        const fn = [eu[1] * ev[2] - eu[2] * ev[1], eu[2] * ev[0] - eu[0] * ev[2], eu[0] * ev[1] - eu[1] * ev[0]];
        const sn = tri.reduce((s, v) => [s[0] + nrmOut[v][0], s[1] + nrmOut[v][1], s[2] + nrmOut[v][2]], [0, 0, 0]);
        if (fn[0] * sn[0] + fn[1] * sn[1] + fn[2] * sn[2] < 0) [tri[1], tri[2]] = [tri[2], tri[1]];
        trisOut.push(...tri);
      }
    }

    if (trisOut.length === 0) return;

    const outline = outlineOf(trisOut, uvOut);
    if (outline.length < 3) return;

    // Slightly ease attached lining UV inward (1.5%, matching shell lining's ease) so curved
    // linings (hoods, sleeves) sit taut inside their outer piece and never buckle outward through it.
    let uMid = 0, vMid = 0;
    for (const [u, v] of uvOut) { uMid += u; vMid += v; }
    uMid /= uvOut.length; vMid /= uvOut.length;
    const uvScale = 0.98;
    for (let i = 0; i < uvOut.length; i++) {
      uvOut[i] = [uMid + (uvOut[i][0] - uMid) * uvScale, vMid + (uvOut[i][1] - vMid) * uvScale];
    }

    // Untangle any self-crossings or host-crossings caused by offsetting inward at tight host folds
    // (holding tacked boundary vertices fixed, and pushing any host crossings inward along -normals).
    // Skipped for composite-lined shells where attached linings are pattern-only.
    const tacks: AttachedLiningPiece['tacks'] = [];
    if (!opts.patternOnly) {
      const fixedSet = new Set<number>();
      const tackTrisLocal = new Map<number, number[]>();
      for (let i = 0; i < tackedFlag.length; i++) {
        if (onSewnFlag[i]) fixedSet.add(i);
        if (tackedFlag[i] && tackInfo[i]) tackTrisLocal.set(i, tackInfo[i]!.hostIds);
      }
      const hostInward = { x: h.points, tris: h.tris, normalOf: (i: number) => [-normals[i][0], -normals[i][1], -normals[i][2]] };
      const keepClear = (moved?: Set<number>) => {
        if (!opts.keepClearOfShell) return;
        for (let i = 0; i < startOut.length; i++) {
          if (fixedSet.has(i) || (moved && !moved.has(i))) continue;
          opts.keepClearOfShell(startOut[i]);
        }
      };
      const pieceIn = { start: startOut, uv: uvOut, tris: trisOut, fixed: fixedSet, farFromSeam: new Set<number>(), tackTris: tackTrisLocal };
      const pieceShell = { start: startOut, uv: uvOut, tris: trisOut, fixed: fixedSet, farFromSeam: new Set<number>() };
      // Combine the garment shell host (if any) with sibling attached hosts (e.g. hoodR when lining hoodL)
      // so an attached lining never pokes across a centre seam into its sibling outer piece.
      const siblings = hosts.filter((o) => o !== h);
      let combinedShellHost = opts.shellHost;
      if (siblings.length) {
        const cx: number[][] = opts.shellHost ? opts.shellHost.x.slice() : [];
        const ctris: number[] = opts.shellHost ? opts.shellHost.tris.slice() : [];
        const cNrm: number[][] = [];
        if (opts.shellHost) for (let i = 0; i < opts.shellHost.x.length; i++) cNrm.push(opts.shellHost.normalOf(i));
        for (const sib of siblings) {
          const base = cx.length;
          const { normals: sibN } = vertexNormals(sib.points, sib.tris);
          for (let i = 0; i < sib.points.length; i++) {
            cx.push(sib.points[i]);
            cNrm.push([-sibN[i][0], -sibN[i][1], -sibN[i][2]]);
          }
          for (let t = 0; t < sib.tris.length; t++) ctris.push(base + sib.tris[t]);
        }
        combinedShellHost = { x: cx, tris: ctris, normalOf: (i: number) => cNrm[i] };
      }
      const sandwichClear = combinedShellHost ? 0.0012 : undefined;
      if (clampedCount > 0) keepClear();
      untangle([pieceIn], clampedCount > 0 ? keepClear : () => {}, hostInward, sandwichClear);
      if (combinedShellHost) {
        for (let round = 0; round < 4; round++) {
          const okShell = untangle([pieceShell], () => {}, combinedShellHost, sandwichClear);
          const okHost = untangle([pieceIn], keepClear, hostInward, sandwichClear);
          if (okShell && okHost) break;
        }
      }

      const tackDepDefault = Math.max(h.thickness, 0.002);
      for (let i = 0; i < uvOut.length; i++) {
        if (tackedFlag[i] && tackInfo[i]) {
          const off = clampedCount > 0 ? tackInfo[i]!.offset : -tackDepDefault;
          tacks.push({ local: i, tri: tackInfo[i]!.tri, bary: tackInfo[i]!.bary, offset: off });
        }
      }
    }

    const vMap = new Map<number, number>();
    for (let i = 0; i < hostVertOf.length; i++) if (hostVertOf[i] >= 0) vMap.set(hostVertOf[i], i);
    vertMaps.set(h.name, vMap);

    const selfStitches: [number, number][] = [];
    for (const [a, b] of h.selfStitches) {
      const la = vMap.get(a), lb = vMap.get(b);
      if (la !== undefined && lb !== undefined && la !== lb) selfStitches.push([la, lb]);
    }

    const edges: FlatEdge[] = outline.map((a, k) => {
      const b = outline[(k + 1) % outline.length];
      if (onSewnFlag[a] && onSewnFlag[b]) return { line: h.sewnLine ?? 'seam', sewn: true, to: [h.name] };
      if (onJoinedFlag[a] && onJoinedFlag[b]) return { line: 'seam', sewn: true, to: [`lining_${h.name}`] };
      return { line: 'hem', sewn: true, to: [h.name], ...(cutBack > 0 && opts.jump > 0 ? { extra: opts.jump } : {}) };
    });

    const piece: AttachedLiningPiece = {
      name: `lining_${h.name}`,
      hostName: h.name,
      uv: uvOut,
      tris: trisOut,
      outline,
      start: startOut,
      normal: nrmOut,
      tacks,
      selfStitches,
      joinTo: [],
      edges,
      ...(h.grain !== undefined ? { grain: h.grain } : {}),
    };
    pieces.push(piece);
    pieceByHost.set(h.name, piece);
  });

  // Wire sibling lining joins (e.g. lining_hoodL <-> lining_hoodR) and mirror pairs.
  hosts.forEach((h) => {
    const lp = pieceByHost.get(h.name);
    const vMapA = vertMaps.get(h.name);
    if (!lp || !vMapA) return;
    for (const j of h.joins) {
      const otherLp = pieceByHost.get(j.piece);
      const vMapB = vertMaps.get(j.piece);
      if (!otherLp || !vMapB) continue;
      const la = vMapA.get(j.local), lb = vMapB.get(j.at);
      if (la !== undefined && lb !== undefined) lp.joinTo.push({ local: la, piece: otherLp.name, at: lb });
    }
    if (h.mirror) {
      const mate = pieceByHost.get(h.mirror);
      if (mate) lp.mirror = mate.name;
    }
  });

  return pieces;
}

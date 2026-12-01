/**
 * A sewing pattern graded across sizes. The draft is parametric, so each
 * size is the same draft cut again on a form at that size (bodyFormSize),
 * not the outlines scaled. The sizes then come out two ways: nested on one
 * sheet, each piece's sizes stacked on a common point (its fold, else its
 * middle) so each line runs round the smaller, every size its own colour and
 * dash and labelled; and one ordinary pattern per size.
 *
 * Store-free. Modelling runs on the cloth modelling pool (clothModelClient);
 * under Node, where there is none, it is done here.
 */

import type { SceneNode } from '../../types/scene';
import * as THREE from 'three';
import type { BodyFormMeasurements, SceneFabric } from '../../types/cloth';
import { garmentForm } from './garments';
import type { ClothModel } from './clothModel';
import { clothModel } from './clothModel';
import { clothInputs } from './clothInputs';
import { modelClothAside } from './clothModelClient';
import { mergeBodyForm } from './bodyFormEdit';
import type { ChartSize } from './bodyFormSize';
import { patternLayoutOptions, patternTitle, piecesFromModel, type GarmentPatternOptions } from './patternExport';
import { cutListLines, drawPieces, packRects, pathOf, patternSvg, titleHeight, TITLE_W, type Drawn, type PatternLayoutOptions, type PatternPiece } from './patternSvg';
import { distToLoop, type Pt } from './patternGeometry';
import { pointInPolygon } from '../polygonOffset';

/** Each size's line: a colour and a dash, so the sizes read apart in colour and in black and white. */
export const GRADE_STYLES: { colour: string; dash: string }[] = [
  { colour: '#dc2626', dash: '' }, { colour: '#2563eb', dash: '6 2' }, { colour: '#16a34a', dash: '2 1.5' },
  { colour: '#9333ea', dash: '8 2 2 2' }, { colour: '#ea580c', dash: '' }, { colour: '#0891b2', dash: '6 2' },
  { colour: '#be185d', dash: '2 1.5' }, { colour: '#4d7c0f', dash: '8 2 2 2' }, { colour: '#1e293b', dash: '' },
  { colour: '#a16207', dash: '6 2' },
];
export const gradeStyle = (i: number) => GRADE_STYLES[i % GRADE_STYLES.length];

/** The size's name as it reads on both figures' charts unambiguously. */
const qualified = (c: ChartSize) => `${c.chart.figure === 'female' ? 'women' : 'men'} ${c.name}`;

/**
 * The scene with every form the garments are cut to set to `size` (its
 * pose kept), and every unfitted garment's own form too.
 */
export function sceneAtSize(nodes: SceneNode[], clothNodes: SceneNode[], size: ChartSize): SceneNode[] {
  const fits = new Set(clothNodes.map((n) => n.cloth?.garment?.fitTo).filter((f): f is string => !!f));
  const ids = new Set(clothNodes.map((n) => n.id));
  const walk = (list: SceneNode[]): SceneNode[] => list.map((n) => {
    let out = n;
    if (n.bodyForm && fits.has(n.name || n.id)) out = { ...out, bodyForm: mergeBodyForm(n.bodyForm, { size: qualified(size) }) };
    const g = n.cloth?.garment;
    if (ids.has(n.id) && g && !g.fitTo && g.form) out = { ...out, cloth: { ...n.cloth!, garment: { ...g, form: mergeBodyForm(g.form, { size: qualified(size) }) } } };
    return n.children?.length ? { ...out, children: walk(n.children) } : out;
  });
  return walk(nodes);
}

/** The form the first of the garments is cut to: what a grade's figure and default range are read from. */
export function gradeForm(clothNodes: SceneNode[], nodes: SceneNode[]): BodyFormMeasurements | undefined {
  for (const n of clothNodes) { const g = n.cloth?.garment; const f = g && garmentForm(g, nodes); if (f) return f; }
  return undefined;
}

export type GradeModeller = (node: SceneNode, world: number[], nodes: SceneNode[]) => Promise<ClothModel | null>;

/** On the modelling pool; under Node, here. */
export const defaultGradeModeller: GradeModeller = async (node, world, nodes) => {
  if (typeof Worker !== 'undefined') return modelClothAside(node, world, nodes);
  return clothModel(node, new THREE.Matrix4().fromArray(world), nodes);
};

export interface GradedSize {
  size: string;
  chart: ChartSize;
  pieces: PatternPiece[];
  /** The scene at that size, for its title block. */
  nodes: SceneNode[];
}

/** Each size's pieces: the garments cut again on forms at that size. `nodes` is the scene as the worker gets it (meshes stripped); `fabrics` its own fabrics. */
export async function gradePatternPieces(clothNodes: SceneNode[], nodes: SceneNode[], sizes: ChartSize[], modeller: GradeModeller = defaultGradeModeller, fabrics?: readonly SceneFabric[]): Promise<{ sizes: GradedSize[]; warnings: string[] }> {
  const warnings: string[] = [];
  const multi = clothNodes.length > 1;
  const out = await Promise.all(sizes.map(async (size) => {
    const at = sceneAtSize(nodes, clothNodes, size);
    const inputs = clothInputs(at, fabrics);
    const pieces: PatternPiece[] = [];
    for (const node of clothNodes) {
      const input = inputs.find((c) => c.node.id === node.id);
      const bodyName = node.name || node.id;
      if (!input) continue;
      try {
        const m = await modeller(input.node, Array.from(input.world.elements), at);
        if (!m) { warnings.push(`${bodyName} at ${size.name}: could not be modelled`); continue; }
        pieces.push(...piecesFromModel(m, bodyName, multi));
      } catch (err) {
        warnings.push(`${bodyName} at ${size.name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return { size: size.name, chart: size, pieces, nodes: at };
  }));
  return { sizes: out, warnings };
}

/** A drawn piece's area centroid. */
function centroidOf(d: Drawn): Pt {
  const loop = d.sew ?? d.cutLines[0];
  let a = 0, cx = 0, cy = 0;
  for (let i = 0; i < loop.length; i++) {
    const p = loop[i], q = loop[(i + 1) % loop.length], c = p.x * q.y - q.x * p.y;
    a += c; cx += (p.x + q.x) * c; cy += (p.y + q.y) * c;
  }
  return Math.abs(a) > 1e-9 ? { x: cx / (3 * a), y: cy / (3 * a) } : { x: (d.x0 + d.x1) / 2, y: (d.y0 + d.y1) / 2 };
}

/**
 * Where a piece's sizes are stacked: at its notches (their middle, on the
 * stitching line), as a grader nests a pattern, when every size has the same
 * notches; else at its middle. A piece on the fold keeps its fold on one line.
 */
function anchorOf(d: Drawn, notchesAgree: boolean): Pt {
  const c = notchesAgree && d.notches.length
    ? { x: d.notches.reduce((s, [p]) => s + p.x, 0) / d.notches.length, y: d.notches.reduce((s, [p]) => s + p.y, 0) / d.notches.length }
    : centroidOf(d);
  return d.fold ? { x: d.fold.x, y: c.y } : c;
}

const SEARCH = 24;

/** How far the most of `small` stands outside `big`, mm (0: all inside). */
function protrusion(small: Pt[], big: Pt[], dx: number, dy: number, stop: number): number {
  let w = 0;
  for (const q0 of small) {
    const q = { x: q0.x + dx, y: q0.y + dy };
    if (pointInPolygon(q, big)) continue;
    w = Math.max(w, distToLoop(q, big));
    if (w >= stop) return w;
  }
  return w;
}

/**
 * Where to put `next` (its shift from its anchor's) so `prev` (placed at
 * `prevAt`) sits inside it best: first its notches (where the sizes are
 * matched, each inside the larger's cutting line), then the rest of its
 * cutting line. Searched within SEARCH mm, coarse then fine, to a quarter
 * millimetre; a piece on the fold moves only along it.
 */
function nestShift(prev: Drawn, prevAt: { dx: number; dy: number }, next: Drawn, at: { dx: number; dy: number }, onFold: boolean): { dx: number; dy: number } {
  const big = next.cutLines[0].map((q) => ({ x: q.x + at.dx, y: q.y + at.dy }));
  const step = Math.max(1, Math.ceil(prev.cutLines[0].length / 120));
  const small = prev.cutLines[0].filter((_, i) => i % step === 0).map((q) => ({ x: q.x + prevAt.dx, y: q.y + prevAt.dy }));
  const notches = prev.notches.flat().map((q) => ({ x: q.x + prevAt.dx, y: q.y + prevAt.dy }));
  // Moving the larger by (u, v) is moving the smaller by (-u, -v). Notches first, to a hundredth of a millimetre.
  const score = (u: number, v: number, stop: { n: number; w: number }) => {
    const n = Math.round(protrusion(notches, big, -u, -v, Infinity) * 100) / 100;
    if (n > stop.n) return null;
    return { n, w: protrusion(small, big, -u, -v, n < stop.n ? Infinity : stop.w) };
  };
  let best = { u: 0, v: 0, ...score(0, 0, { n: Infinity, w: Infinity })! };
  const tryAt = (u: number, v: number) => { const r = score(u, v, best); if (r && (r.n < best.n || r.w < best.w - 1e-9)) best = { u, v, ...r }; };
  for (let u = onFold ? 0 : -SEARCH; u <= (onFold ? 0 : SEARCH); u += 4) for (let v = -SEARCH; v <= SEARCH; v += 4) tryAt(u, v);
  const c = { ...best };
  for (let u = c.u - 3; u <= c.u + 3; u++) for (let v = c.v - 3; v <= c.v + 3; v++) if (!onFold || u === 0) tryAt(u, v);
  const f = { ...best };
  for (let u = f.u - 1; u <= f.u + 1 + 1e-9; u += 0.25) for (let v = f.v - 1; v <= f.v + 1 + 1e-9; v += 0.25) if (!onFold || u === 0) tryAt(u, v);
  return { dx: at.dx + best.u, dy: at.dy + best.v };
}

/** Where a ray from `o` at `angle` last leaves `loop`. */
function rayExit(loop: Pt[], o: Pt, angle: number): Pt | null {
  const dx = Math.cos(angle), dy = Math.sin(angle);
  let best = -1;
  for (let i = 0; i < loop.length; i++) {
    const a = loop[i], b = loop[(i + 1) % loop.length];
    const ex = b.x - a.x, ey = b.y - a.y, den = dx * ey - dy * ex;
    if (Math.abs(den) < 1e-12) continue;
    const t = ((a.x - o.x) * ey - (a.y - o.y) * ex) / den, u = ((a.x - o.x) * dy - (a.y - o.y) * dx) / den;
    if (t > 0 && u >= 0 && u <= 1 && t > best) best = t;
  }
  return best > 0 ? { x: o.x + dx * best, y: o.y + dy * best } : null;
}

const mv = (q: Pt, dx: number, dy: number) => ({ x: q.x + dx, y: q.y + dy });

export interface GradedLayout {
  pieces: {
    name: string;
    cut: string;
    x: number; y: number; w: number; h: number;
    /** Each size's lines, placed, smallest first. */
    sizes: { size: string; path: string; outlinePts: Pt[]; sewPath?: string; notches: { x1: number; y1: number; x2: number; y2: number }[]; darts: { stitch?: string; points: Pt[] }[]; label?: Pt }[];
    /** From the smallest size, inside every line: its name, grain, fold and seam labels. */
    inner: { label: Pt; grain?: { x: number; x0: number; y0: number; x1: number; y1: number; angle?: number }; fold?: { x: number; y0: number; y1: number }; seamLabels: { x: number; y: number; angle: number; text: string }[] };
  }[];
  title?: { x: number; y: number; w: number; h: number; lines: string[] };
  legend: { x: number; y: number; w: number; h: number; sizes: string[] };
  width: number;
  height: number;
}

const GAP = 15, MARGIN = 20;

/** Every size's pieces nested, piece by piece, and packed onto one sheet. */
export function layoutGraded(sets: { size: string; pieces: PatternPiece[] }[], options: PatternLayoutOptions = {}): GradedLayout {
  const drawnBySize = sets.map((s) => drawPieces(s.pieces, options));
  const names = [...new Set(drawnBySize.flatMap((ds) => ds.map((d) => d.name)))];
  const groups = names.map((name) => {
    const per = drawnBySize.map((ds, i) => ({ i, d: ds.find((d) => d.name === name) })).filter((x): x is { i: number; d: Drawn } => !!x.d);
    // Each size moved so its anchor is at the origin.
    const agree = per.every(({ d }) => d.notches.length === per[0].d.notches.length);
    const shifts = per.map(({ d }) => { const a = anchorOf(d, agree); return { dx: -a.x, dy: -a.y }; });
    // Then each size settled round the one before it, near there: where the smaller stands out of it least.
    for (let k = 1; k < per.length; k++) {
      const s = nestShift(per[k - 1].d, shifts[k - 1], per[k].d, shifts[k], !!per[k].d.fold);
      shifts[k] = s;
    }
    const x0 = Math.min(...per.map(({ d }, k) => d.x0 + shifts[k].dx)), y0 = Math.min(...per.map(({ d }, k) => d.y0 + shifts[k].dy));
    const x1 = Math.max(...per.map(({ d }, k) => d.x1 + shifts[k].dx)), y1 = Math.max(...per.map(({ d }, k) => d.y1 + shifts[k].dy));
    return { name, per, shifts, x0, y0, x1, y1 };
  });
  const sizes = sets.map((s) => s.size);
  const title = options.titleBlock?.length ? [...options.titleBlock, ...cutListLines(drawnBySize[drawnBySize.length - 1] ?? [])] : undefined;
  const legendH = 12 + 6 * sizes.length;
  const rects = [...groups.map((g) => ({ w: g.x1 - g.x0, h: g.y1 - g.y0 })), { w: TITLE_W, h: legendH }, ...(title ? [{ w: TITLE_W, h: titleHeight(title) }] : [])];
  const M = Math.max(0, options.marginMm ?? MARGIN);
  const area = rects.reduce((acc, r) => acc + (r.w + GAP) * (r.h + GAP), 0);
  const inner = Math.max(Math.max(0, ...rects.map((r) => r.w)), options.widthMm ? options.widthMm - 2 * M : Math.sqrt(area));
  const { at, length } = packRects(rects, inner, GAP);
  const pieces: GradedLayout['pieces'] = groups.map((g, gi) => {
    const X = M + at[gi].x - g.x0, Y = M + at[gi].y - g.y0;
    const lines = g.per.map(({ i, d }, k) => {
      const dx = X + g.shifts[k].dx, dy = Y + g.shifts[k].dy;
      const outlinePts = d.cutLines[0].map((q) => mv(q, dx, dy));
      return {
        size: sizes[i],
        path: d.cutLines.map((l) => pathOf(l, dx, dy)).join(' '),
        outlinePts,
        ...(d.sew ? { sewPath: pathOf(d.sew, dx, dy) } : {}),
        notches: d.notches.map(([a, b]) => ({ x1: a.x + dx, y1: a.y + dy, x2: b.x + dx, y2: b.y + dy })),
        darts: d.darts.map((dt) => ({ ...(dt.stitch ? { stitch: pathOf(dt.stitch, dx, dy) } : {}), points: dt.points.map((q) => mv(q, dx, dy)) })),
      };
    });
    // Each size's name where its cutting line crosses one ray out from the anchor, up and to the side: in step, a grade apart.
    const o = { x: X, y: Y }, side = g.per[0].d.fold ? -Math.PI / 4 : -Math.PI / 3;
    const labelled = lines.map((l) => ({ ...l, ...(() => { const p = rayExit(l.outlinePts, o, side); return p ? { label: p } : {}; })() }));
    const s0 = g.per[0], d0 = s0.d, dx0 = X + g.shifts[0].dx, dy0 = Y + g.shifts[0].dy;
    return {
      name: g.name, cut: d0.cut, x: M + at[gi].x, y: M + at[gi].y, w: g.x1 - g.x0, h: g.y1 - g.y0,
      sizes: labelled,
      inner: {
        label: mv(d0.label, dx0, dy0),
        ...(d0.grain ? { grain: { x: d0.grain.x + dx0, x0: d0.grain.x0 + dx0, y0: d0.grain.y0 + dy0, x1: d0.grain.x1 + dx0, y1: d0.grain.y1 + dy0, ...(d0.grain.angle !== undefined ? { angle: d0.grain.angle } : {}) } } : {}),
        ...(d0.fold ? { fold: { x: d0.fold.x + dx0, y0: d0.fold.y0 + dy0, y1: d0.fold.y1 + dy0 } } : {}),
        seamLabels: d0.seamLabels.map((l) => ({ ...l, x: l.x + dx0, y: l.y + dy0 })),
      },
    };
  });
  const li = groups.length;
  const legend = { x: M + at[li].x, y: M + at[li].y, w: TITLE_W, h: legendH, sizes };
  const titleAt = title ? { x: M + at[li + 1].x, y: M + at[li + 1].y, w: TITLE_W, h: titleHeight(title), lines: title } : undefined;
  const used = Math.max(0, ...rects.map((r, i) => M + at[i].x + r.w)) + M;
  return { pieces, ...(titleAt ? { title: titleAt } : {}), legend, width: Math.max(100, options.widthMm ?? 0, used), height: length + 2 * M };
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const f1 = (v: number) => v.toFixed(1);

/**
 * The nested sheet, 1 unit = 1 mm. Every size's lines are marked to draw
 * (data-operation="etch"), not cut: a sheet of nested lines is traced off a
 * size at a time. To cut one size, cut its own file.
 */
export function gradedPatternSvg(sets: { size: string; pieces: PatternPiece[] }[], title: string, options: PatternLayoutOptions = {}): { svg: string; layout: GradedLayout } {
  const L = layoutGraded(sets, options);
  const styleOf = (size: string) => gradeStyle(L.legend.sizes.indexOf(size));
  const stroke = (size: string, w: number) => { const s = styleOf(size); return `stroke="${s.colour}" stroke-width="${w}"${s.dash ? ` stroke-dasharray="${s.dash}"` : ''}`; };
  const body = L.pieces.map((p) => {
    const lx = p.inner.label.x, ly = p.inner.label.y;
    return [
      `<g data-piece="${esc(p.name)}">`,
      ...p.sizes.flatMap((s) => [
        `<path d="${s.path}" data-operation="etch" data-size="${esc(s.size)}" fill="none" ${stroke(s.size, 0.45)}><title>${esc(s.size)}: cutting line</title></path>`,
        ...(s.sewPath ? [`<path d="${s.sewPath}" data-operation="etch" data-size="${esc(s.size)}" fill="none" stroke="${styleOf(s.size).colour}" stroke-width="0.2" stroke-dasharray="1 1" opacity="0.7"><title>${esc(s.size)}: stitching line</title></path>`] : []),
        ...s.notches.map((n) => `<line x1="${f1(n.x1)}" y1="${f1(n.y1)}" x2="${f1(n.x2)}" y2="${f1(n.y2)}" data-operation="etch" data-size="${esc(s.size)}" stroke="${styleOf(s.size).colour}" stroke-width="0.45"><title>${esc(s.size)}: notch</title></line>`),
        ...s.darts.flatMap((d) => [
          ...(d.stitch ? [`<path d="${d.stitch}" data-operation="etch" data-size="${esc(s.size)}" fill="none" ${stroke(s.size, 0.3)}><title>${esc(s.size)}: dart, fold and stitch</title></path>`] : []),
          ...d.points.map((q) => `<path d="M${f1(q.x - 1.5)} ${f1(q.y)} L${f1(q.x + 1.5)} ${f1(q.y)} M${f1(q.x)} ${f1(q.y - 1.5)} L${f1(q.x)} ${f1(q.y + 1.5)}" data-operation="etch" data-size="${esc(s.size)}" fill="none" stroke="${styleOf(s.size).colour}" stroke-width="0.35"><title>${esc(s.size)}: dart point</title></path>`),
        ]),
        ...(s.label ? [`<text x="${f1(s.label.x + 1)}" y="${f1(s.label.y - 1)}" data-operation="etch" font-size="3" font-family="sans-serif" fill="${styleOf(s.size).colour}">${esc(s.size)}</text>`] : []),
      ]),
      ...(p.inner.fold ? [`<line x1="${f1(p.inner.fold.x)}" y1="${f1(p.inner.fold.y0)}" x2="${f1(p.inner.fold.x)}" y2="${f1(p.inner.fold.y1)}" data-operation="etch" stroke="#000" stroke-width="0.4"><title>place on fold</title></line>`] : []),
      ...(p.inner.grain ? [`<line x1="${f1(p.inner.grain.x1)}" y1="${f1(p.inner.grain.y1)}" x2="${f1(p.inner.grain.x0)}" y2="${f1(p.inner.grain.y0)}" data-operation="etch" stroke="#555" stroke-width="0.4" marker-end="url(#arrow)"><title>grain: parallel to the selvedge</title></line>`] : []),
      ...p.inner.seamLabels.map((l) => `<text x="${f1(l.x)}" y="${f1(l.y)}" transform="rotate(${l.angle} ${f1(l.x)} ${f1(l.y)})" data-operation="etch" font-size="3.2" font-family="sans-serif" text-anchor="middle" dominant-baseline="middle" fill="#334155">${esc(l.text)}</text>`),
      `<text x="${f1(lx)}" y="${f1(ly - 4)}" data-operation="etch" font-size="8" font-weight="bold" font-family="sans-serif" text-anchor="middle">${esc(p.name)}</text>`,
      `<text x="${f1(lx)}" y="${f1(ly + 4)}" data-operation="etch" font-size="5" font-family="sans-serif" text-anchor="middle">${esc(p.cut)} · ${esc(L.legend.sizes[0])}–${esc(L.legend.sizes[L.legend.sizes.length - 1])}</text>`,
      `</g>`,
    ].join('\n');
  }).join('\n');
  const lg = L.legend;
  const legend = [
    `<rect x="${f1(lg.x)}" y="${f1(lg.y)}" width="${f1(lg.w)}" height="${f1(lg.h)}" data-operation="etch" fill="none" stroke="#000" stroke-width="0.4"/>`,
    `<text x="${f1(lg.x + 5)}" y="${f1(lg.y + 8)}" data-operation="etch" font-size="4.5" font-weight="bold" font-family="sans-serif">Sizes (each line its own colour and dash)</text>`,
    ...lg.sizes.map((s, i) => {
      const y = lg.y + 14 + 6 * i;
      return `<line x1="${f1(lg.x + 5)}" y1="${f1(y - 1.2)}" x2="${f1(lg.x + 30)}" y2="${f1(y - 1.2)}" data-operation="etch" ${stroke(s, 0.6)}/><text x="${f1(lg.x + 34)}" y="${f1(y)}" data-operation="etch" font-size="4" font-family="sans-serif">${esc(s)}</text>`;
    }),
  ].join('\n');
  const t = L.title;
  const titleBlock = t ? [
    `<rect x="${f1(t.x)}" y="${f1(t.y)}" width="${f1(t.w)}" height="${f1(t.h)}" data-operation="etch" fill="none" stroke="#000" stroke-width="0.4"/>`,
    ...t.lines.map((line, i) => `<text x="${f1(t.x + 5)}" y="${f1(t.y + 10 + 6.5 * i)}" data-operation="etch" font-size="${i === 0 ? 6 : 4}" ${i === 0 ? 'font-weight="bold" ' : ''}font-family="sans-serif">${esc(line)}</text>`),
    `<rect x="${f1(t.x + t.w - 57)}" y="${f1(t.y + 7)}" width="50" height="50" data-operation="etch" fill="none" stroke="#000" stroke-width="0.4"><title>test square: 50 mm</title></rect>`,
    `<text x="${f1(t.x + t.w - 32)}" y="${f1(t.y + 32)}" data-operation="etch" font-size="4" font-family="sans-serif" text-anchor="middle">50 × 50 mm</text>`,
  ].join('\n') : '';
  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${L.width.toFixed(0)}mm" height="${L.height.toFixed(0)}mm" viewBox="0 0 ${L.width.toFixed(1)} ${L.height.toFixed(1)}">`,
    `<title>${esc(title)} graded ${esc(lg.sizes.join(', '))}</title>`,
    `<defs><marker id="arrow" viewBox="0 0 10 10" refX="5" refY="5" markerWidth="4" markerHeight="4" orient="auto-start-reverse"><path d="M0 0 L10 5 L0 10 z" fill="#555"/></marker></defs>`,
    body, legend, titleBlock, `</svg>`,
  ].join('\n');
  return { svg, layout: L };
}

export interface GradedPatternResult {
  ok: true;
  /** Every size nested on one sheet. */
  svg: string;
  layout: GradedLayout;
  /** One ordinary pattern per size, to cut. */
  perSize: { size: string; svg: string; pieceNames: string[] }[];
  sizes: string[];
  warnings: string[];
}

/**
 * The garments' pattern graded across `sizes`: the nested sheet and a file
 * per size, with the same options as the one-size pattern. `nodes` is the
 * scene with its meshes stripped (as the modelling workers take it).
 */
export async function exportGradedPattern(
  clothNodes: SceneNode[], nodes: SceneNode[], sizes: ChartSize[],
  options: GarmentPatternOptions & { title?: string; fabrics?: readonly SceneFabric[] } = {}, modeller?: GradeModeller,
): Promise<GradedPatternResult | { ok: false; error: string; warnings: string[] }> {
  if (!sizes.length) return { ok: false, error: 'no sizes to grade across', warnings: [] };
  const { sizes: graded, warnings } = await gradePatternPieces(clothNodes, nodes, sizes, modeller, options.fabrics);
  const done = graded.filter((g) => g.pieces.length);
  if (!done.length) return { ok: false, error: 'no size could be cut', warnings };
  const base = patternLayoutOptions(options);
  const title = options.title ?? (clothNodes.length === 1 ? `${clothNodes[0].name || clothNodes[0].id} pattern` : 'garment pattern');
  const head = patternTitle(clothNodes, [], done[0].pieces, base).filter((l) => !l.startsWith('Size'));
  const nested = gradedPatternSvg(done.map((g) => ({ size: g.size, pieces: g.pieces })), title, {
    ...base, titleBlock: [head[0], `Graded ${done.map((g) => g.size).join(', ')}: each size cut on its own form, nested`, ...head.slice(1)],
  });
  const perSize = done.map((g) => ({
    size: g.size,
    svg: patternSvg(g.pieces, `${title} ${g.size}`, { ...base, titleBlock: patternTitle(clothNodes, g.nodes, g.pieces, base) }),
    pieceNames: g.pieces.map((p) => p.name),
  }));
  return { ok: true, svg: nested.svg, layout: nested.layout, perSize, sizes: done.map((g) => g.size), warnings };
}

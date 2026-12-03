/**
 * Shapes to sew on, as data: each writes ordinary `attached` entries
 * (GarmentAttachment), sized from the line they go on and the part of the
 * body that line goes round (if any), which are then edited like any other
 * piece sewn on. The builder knows nothing of them.
 *
 *  - A tube: one piece as wide as its line, tapering to its end, its two
 *    sides sewn together (a sleeve, a leg, a sock, a tube on any line).
 *  - A hood: two sides, each sewn along its share of the line and up a
 *    seam round the back and over the crown to the face, or with a centre
 *    panel between them along that seam; the rest of the outline the face
 *    opening.
 *  - A brim: an arc-length-matched visor or full-round hat brim projected
 *    from the 3D host line onto its best-fit plane, stood out by `depth`.
 *  - A ruffle: a gathered, flared flounce tier along a line.
 *  - A pocket: a mitered-bottom patch pocket along a line.
 *  - A bow: structured butterfly loops and splayed tails sewn at a knot span.
 *
 * Pure and store-free.
 */

import type { ClothMaterial, FabricName, GarmentAttachment, MotifKind } from '../../types/cloth';
import { motifOutline } from './garmentMotifs';

/** The line a shape goes on, as measured on the garment, and the part of the body it goes round (if it does). */
export interface SewOnLine {
  /** Its name, as `along` takes it. */
  along: string;
  /** Its length round, metres. */
  length: number;
  closed: boolean;
  /** Ordered 3D points along the line (`0..1`, from front middle toward +x on closed lines), metres. */
  linePoints?: number[][];
  part?: {
    name: string;
    /** From the line on along the part to where a covering of it ends (a wrist, an ankle) and to its very end (a crown, a fingertip), metres. */
    toEnd: number;
    reach: number;
    /** Round the part, `d` on from the line, metres. */
    girthAt: (d: number) => number;
  };
}

const r4 = (v: number) => Math.round(v * 1e4) / 1e4;
const pt = (u: number, v: number): [number, number] => [r4(u), r4(v)];

export interface TubeShape {
  name?: string;
  /** From the line to its end, metres (default: to the end of what it covers; 0.45 off the body). */
  length?: number;
  /** Round its end, metres (default: the part's girth there with `ease`; off the body, 0.8 of its line). */
  end?: number;
  /** Room round the part at its end, metres (default 0.06). */
  ease?: number;
  /** Starts worn round the part its line goes round, or straight out from a line round none (default true); off, it hangs from the line. */
  fit?: boolean;
}

export const TUBE_DEFAULTS = { length: 0.45, ease: 0.06, endRatio: 0.8 };

/** A tube sewn round the line: its top edge the line's length, its sides joined. */
export function tubeShape(line: SewOnLine, o: TubeShape = {}): GarmentAttachment[] {
  const W = line.length, part = line.part;
  const L = Math.max(0.02, o.length ?? (part ? Math.max(0.05, part.toEnd) : TUBE_DEFAULTS.length));
  const end = Math.min(W, Math.max(0.05, o.end ?? (part ? part.girthAt(L) + (o.ease ?? TUBE_DEFAULTS.ease) : TUBE_DEFAULTS.endRatio * W)));
  const inset = (W - end) / 2;
  return [{
    name: o.name ?? 'tube', along: line.along, sewn: [0, 1],
    outline: [pt(0, 0), pt(W, 0), pt(W - inset, -L), pt(inset, -L)],
    joins: [{ a: [1, 2], b: [3, 0], reversed: true }],
    ...((o.fit ?? true) && line.closed ? { fit: true } : {}),
  }];
}

export interface HoodShape {
  name?: string;
  /** From the line up over the part to the top of the crown seam, metres (default: the part's reach with `ease`; 0.34 off the body). */
  height?: number;
  /** Front to back across its top, from the face opening to the crown seam, metres (default from the part's girth at mid height). */
  depth?: number;
  /** A centre panel this wide between the two sides, along the crown seam, metres (default 0: the sides seamed to each other). */
  panel?: number;
  /** Across the face opening at its widest, metres (default 0.24). */
  face?: number;
  /** Room round the part, metres (default 0.03). */
  ease?: number;
  /** Worn up over the part its line goes round (default true); off, put on up and pushed back over the line before the scene starts. Round no part, it hangs from the line. */
  up?: boolean;
  /** The face opening drawn in by elastic or a drawstring in a channel round it, to this share of its length (default 1: neither). */
  drawn?: number;
  /** On a closed line, the share of it left between the sides' front corners (default 0.01). */
  gap?: number;
}

export const HOOD_DEFAULTS = { height: 0.34, ease: 0.03, gap: 0.01, panel: 0, face: 0.24 };

/**
 * A hood on the line: two sides (`<name>L` on the wearer's left, `<name>R`)
 * and, with `panel`, `<name>Panel` between them. Round a closed line the
 * sides meet near its front middle; along an open one (an opening's
 * neckline) they run from its ends.
 */
export function hoodShape(line: SewOnLine, o: HoodShape = {}): GarmentAttachment[] {
  const base = o.name ?? 'hood', part = line.part, ease = o.ease ?? HOOD_DEFAULTS.ease;
  const N = line.length, P = Math.max(0, Math.min(0.5 * N, o.panel ?? HOOD_DEFAULTS.panel));
  const gap = line.closed ? Math.max(0, Math.min(0.2, o.gap ?? HOOD_DEFAULTS.gap)) : 0;
  const n = (N * (1 - gap) - P) / 2;
  const h = Math.max(0.1, o.height ?? (part ? part.reach + ease : HOOD_DEFAULTS.height));
  const girth = part ? part.girthAt(0.6 * part.reach) : 2 * N;
  const d = Math.max(0.04, Math.min(n - 0.02, o.depth ?? 0.38 * girth + ease - P / 2));
  // One side, its neck edge from the front (u = 0) back to the seam (u = n),
  // then up the back, round the crown and forward over the top to the face:
  // the crown seam; then down the face to the front again.
  const rc = Math.min(0.6 * d, 0.45 * h), hb = h - rc;
  const side: [number, number][] = [pt(0, 0), pt(n, 0)];
  for (let k = 1; k <= 3; k++) side.push(pt(n, (-hb * k) / 3));
  for (let k = 1; k <= 5; k++) { const a = (k / 5) * (Math.PI / 2); side.push(pt(n - rc + rc * Math.cos(a), -hb - rc * Math.sin(a))); }
  if (d > rc + 1e-3) side.push(pt(n - d, -h));
  const top = side.length - 1;
  // Down the face: back beside it at its widest (half the opening round the
  // part from its front, as a share of the side's neck edge, which runs from
  // the front to the back), forward again to the throat.
  const r = girth / (2 * Math.PI) + ease, back = Math.min(0.6, (Math.max(0.02, o.face ?? HOOD_DEFAULTS.face) / 2 / r) / Math.PI);
  const uc = Math.min(n * back, Math.max(0, n - d) + 0.6 * (n - Math.max(0, n - d)));
  side.push(pt(Math.max(uc, n - d) * 0.9 + uc * 0.1, -0.72 * h), pt(uc, -0.45 * h), pt(0.6 * uc, -0.18 * h));
  const m = side.length;
  // Sides laid along the line by fractions of it: round a closed line from
  // its front middle toward the wearer's left; along an open one from its
  // right-hand end. Each side's neck edge runs the way its share does.
  const g = gap / 2, mid = 0.5, p = P / N / 2;
  const leftSpan: [number, number] = line.closed ? [g, mid - p] : [mid + p, 1];
  const rightSpan: [number, number] = line.closed ? [mid + p, 1 - g] : [0, mid - p];
  // Front first along its share: the outline as drawn (mirrored on the right). Back first: run the other way.
  const drawIn = o.drawn !== undefined && o.drawn < 0.999 ? Math.max(0.25, o.drawn) : 0;
  const make = (name: string, span: [number, number], mirror: boolean, frontFirst: boolean) => {
    const drawn = side.map(([u, v]) => pt(mirror ? -u : u, v));
    const outline = frontFirst ? drawn : drawn.slice().reverse();
    const at = (k: number) => (frontFirst ? k : m - 1 - k);
    // Its seam from the nape to the top, as a stretch of its outline (which runs round from a to b).
    const seam: [number, number] = frontFirst ? [at(1), at(top)] : [at(top), at(1)];
    const face: [number, number] = frontFirst ? [top, 0] : [m - 1, m - 1 - top];
    return { entry: { name, along: line.along, span, sewn: (frontFirst ? [at(0), at(1)] : [at(1), at(0)]) as [number, number], outline, ...(drawIn ? { elastics: [{ edge: face, ratio: drawIn }] } : {}) } as GarmentAttachment, seam, upward: frontFirst };
  };
  const leftFrontFirst = line.closed, rightFrontFirst = !line.closed;
  const L = make(`${base}L`, leftSpan, false, leftFrontFirst), R = make(`${base}R`, rightSpan, true, rightFrontFirst);
  // Which side comes first along the line: at the start of the middle share.
  const [first, second] = line.closed ? [L, R] : [R, L];
  const out: GarmentAttachment[] = [];
  if (P > 1e-4) {
    let seamLen = 0;
    for (let k = 1; k < top; k++) seamLen += Math.hypot(side[k + 1][0] - side[k][0], side[k + 1][1] - side[k][1]);
    const panel: GarmentAttachment = {
      name: `${base}Panel`, along: line.along, span: [mid - p, mid + p], sewn: [0, 1],
      outline: [pt(-P / 2, 0), pt(P / 2, 0), pt(P / 2, -seamLen), pt(-P / 2, -seamLen)],
      ...(drawIn ? { elastics: [{ edge: [2, 3] as [number, number], ratio: drawIn }] } : {}),
      // Its side at its start (top to nape: 3 round to 0) to the first side's seam, its other (nape to top: 1 to 2) to the second's.
      joins: [
        { a: [3, 0], b: first.seam, reversed: first.upward, with: first.entry.name },
        { a: [1, 2], b: second.seam, reversed: !second.upward, with: second.entry.name },
      ],
    };
    out.push(first.entry, second.entry, panel);
  } else {
    // The sides' seams together, nape to nape.
    first.entry.joins = [{ a: first.seam, b: second.seam, reversed: first.upward !== second.upward, with: second.entry.name }];
    out.push(first.entry, second.entry);
  }
  // Down: put on up, then pushed back over the line, as a hood is taken down.
  return part ? out.map((e) => ({ ...e, fit: true, ...((o.up ?? true) ? {} : { pushedBack: true }) })) : out;
}

/** Stiff polyethylene visor/brim board material overrides (flexural rigidity > BOARD_STIFFNESS). */
export const BRIM_BOARD_OVERRIDES: Partial<ClothMaterial> = {
  thickness: 0.0015,
  young: 1e9,
  arealDensity: 0.9,
  give: 0,
  easeIn: 0,
};

export interface BrimShape {
  name?: string;
  /** Outward projection depth of the brim or visor, metres (default 0.07). */
  depth?: number;
  /** Optional `[from, to]` fraction along the host line (e.g. `[0.82, 0.18]` across the front of a hat band). */
  span?: [number, number];
  /** Pre-curve radius across the visor chord, metres (e.g. 0.16 for a curved baseball cap peak). */
  bend?: number;
  /** Stiff visor/brim board material overrides above `BOARD_STIFFNESS` (default true). */
  board?: boolean;
  /** Taper outer depth smoothly into the ends as `sqrt(1 - f^4)` (default: true on partial spans, false on full closed brims). */
  taper?: boolean;
  material?: FabricName;
  rgba?: number[];
}

export const BRIM_DEFAULTS = { depth: 0.07, innerSegs: 12, outerSegs: 24, fullSegs: 24 };

const dot3 = (a: number[], b: number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const sub3 = (a: number[], b: number[]) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross3 = (a: number[], b: number[]) => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const unit3 = (a: number[]): number[] | null => {
  const l = Math.hypot(a[0], a[1], a[2]);
  return l > 1e-12 ? [a[0] / l, a[1] / l, a[2] / l] : null;
};

/** Parameterize 3D polyline `pts` by fraction `0..1`, matching `garmentAttached.lineAlong` front-zero alignment on closed loops. */
function sampleHostCurve(pts: number[][], closed: boolean) {
  const ids = closed ? [...pts, pts[0]] : pts;
  const cum = [0];
  for (let k = 1; k < ids.length; k++) cum.push(cum[k - 1] + Math.hypot(...(sub3(ids[k], ids[k - 1]) as [number, number, number])));
  const total = cum[cum.length - 1] || 1;
  const centroid = [0, 0, 0];
  if (closed && pts.length > 2) {
    let wSum = 0;
    for (let k = 0; k < pts.length; k++) {
      const a = pts[k], b = pts[(k + 1) % pts.length], l = Math.hypot(...(sub3(b, a) as [number, number, number]));
      for (let q = 0; q < 3; q++) centroid[q] += ((a[q] + b[q]) / 2) * l;
      wSum += l;
    }
    for (let q = 0; q < 3; q++) centroid[q] /= wSum || 1;
  } else {
    for (const p of pts) for (let q = 0; q < 3; q++) centroid[q] += p[q] / Math.max(1, pts.length);
  }
  let s0 = 0;
  if (closed && pts.length > 2) {
    const turn = (p: number[]) => Math.atan2(p[0] - centroid[0], -(p[1] - centroid[1]));
    const t0 = turn(pts[0]);
    if (t0 < 0) {
      const t1 = turn(pts[1]);
      if (t1 > t0) s0 = Math.min(1, -t0 / (t1 - t0)) * cum[1];
    } else if (t0 > 0) {
      const tl = turn(pts[pts.length - 1]);
      if (tl < t0) s0 = -Math.min(1, t0 / (t0 - tl)) * (total - cum[cum.length - 2]);
    }
  }
  const at = (f: number): number[] => {
    const s = closed ? ((((f * total + s0) % total) + total) % total) : Math.max(0, Math.min(1, f)) * total;
    let k = 1;
    while (k < cum.length - 1 && cum[k] < s) k++;
    const a = ids[k - 1], b = ids[k], u = cum[k] > cum[k - 1] ? (s - cum[k - 1]) / (cum[k] - cum[k - 1]) : 0;
    return [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u, a[2] + (b[2] - a[2]) * u];
  };
  return { total, centroid, at };
}

/** Synthesize fallback 3D points when `line.linePoints` is omitted. */
function defaultLinePoints(line: SewOnLine): number[][] {
  const L = Math.max(0.04, line.length);
  if (line.closed) {
    const r = L / (2 * Math.PI), n = 64;
    return Array.from({ length: n }, (_, k) => {
      const a = (2 * Math.PI * k) / n;
      return [r * Math.sin(a), -r * Math.cos(a), 0];
    });
  }
  return [[-L / 2, 0, 0], [0, 0, 0], [L / 2, 0, 0]];
}

/**
 * Seam-matched visor or hat brim: projects the 3D sewn arc onto its best-fit
 * local plane with exact arc-length preservation so the inner curve matches
 * the host seam without stretching or buckling, and offsets the outer edge
 * forward/outward by `depth` (tapering smoothly as `sqrt(1 - f^4)` for peaked
 * visors on partial spans, or all-round with a joined seam for full brims).
 */
export function brimShape(line: SewOnLine, o: BrimShape = {}): GarmentAttachment[] {
  const name = o.name ?? 'brim';
  const depth = Math.max(0.015, o.depth ?? BRIM_DEFAULTS.depth);
  const board = o.board ?? true;
  const pts3 = line.linePoints && line.linePoints.length >= 2 ? line.linePoints : defaultLinePoints(line);
  const curve = sampleHostCurve(pts3, line.closed);
  const [s0, sTo] = o.span ?? [0, 1];
  const spanFrac = line.closed && sTo < s0 ? 1 - s0 + sTo : Math.max(0.01, Math.min(1, sTo - s0));
  const isFullClosed = line.closed && spanFrac >= 0.99;
  const peaked = o.taper ?? !isFullClosed;

  const commonProps: Partial<GarmentAttachment> = {
    ...(o.bend ? { bend: o.bend } : {}),
    ...(board
      ? { material: o.material ?? 'canvas', materialOverrides: { ...BRIM_BOARD_OVERRIDES } }
      : o.material ? { material: o.material } : {}),
    ...(o.rgba ? { rgba: o.rgba } : {}),
  };

  if (isFullClosed) {
    // Full 360° brim: project closed loop onto best-fit plane so f: 0 -> 1 runs CW around the hole
    // (making [...inner, ...outer] positive-area CCW with inward = +1), with a tiny seam gap closed by `joins`.
    const p0 = curve.at(0), pQuarter = curve.at(0.25);
    const v0 = sub3(p0, curve.centroid), vQ = sub3(pQuarter, curve.centroid);
    const nLoop = unit3(cross3(v0, vQ)) ?? [0, 0, 1];
    const eV = unit3(sub3(v0, nLoop.map((c) => c * dot3(v0, nLoop)))) ?? [0, 1, 0];
    const eU = unit3(cross3(nLoop, eV)) ?? [1, 0, 0];
    const N = BRIM_DEFAULTS.fullSegs;
    const gapFrac = 0.008;
    const raw: [number, number][] = [];
    for (let k = 0; k <= N; k++) {
      const f = gapFrac / 2 + ((1 - gapFrac) * k) / N;
      const q = sub3(curve.at(f), curve.centroid);
      raw.push([dot3(q, eU), dot3(q, eV)]);
    }
    let rawLen = 0;
    for (let k = 1; k <= N; k++) rawLen += Math.hypot(raw[k][0] - raw[k - 1][0], raw[k][1] - raw[k - 1][1]);
    const scale = rawLen > 1e-6 ? (line.length * (1 - gapFrac)) / rawLen : 1;
    const inner: [number, number][] = raw.map(([u, v]) => [u * scale, v * scale]);
    const outer: [number, number][] = [];
    for (let k = N; k >= 0; k--) {
      const prev = inner[Math.max(0, k - 1)], next = inner[Math.min(N, k + 1)];
      const dx = next[0] - prev[0], dy = next[1] - prev[1], l = Math.hypot(dx, dy) || 1;
      // Left-hand normal of CW inner loop points radially outward.
      const nx = -dy / l, ny = dx / l;
      const f = -1 + (2 * k) / N;
      const dHere = peaked ? depth * Math.sqrt(Math.max(0, 1 - f ** 4)) : depth;
      outer.push(pt(inner[k][0] + nx * dHere, inner[k][1] + ny * dHere));
    }
    return [{
      name,
      along: line.along,
      sewn: [0, N],
      outline: [...inner.map(([u, v]) => pt(u, v)), ...outer],
      joins: [{ a: [N, N + 1], b: [2 * N + 1, 0], reversed: true }],
      ...commonProps,
    }];
  }

  // Partial-span visor or open-line brim: fine arc-length unrolling onto local plane (eU along chord, eV outward).
  const dense = 192;
  const samples3: number[][] = [];
  for (let k = 0; k <= dense; k++) samples3.push(curve.at(s0 + (spanFrac * k) / dense));
  const pStart = samples3[0], pMid = samples3[dense / 2], pEnd = samples3[dense];
  const chord = sub3(pEnd, pStart);
  const eU = unit3(chord) ?? [1, 0, 0];
  const fromC = sub3(pMid, curve.centroid);
  const outProj = sub3(fromC, eU.map((c) => c * dot3(fromC, eU)));
  const fallbackOut = [-eU[1], eU[0], 0];
  const eV = unit3(outProj) ?? unit3(fallbackOut) ?? [0, -1, 0];

  const unrolled: [number, number][] = [[0, 0]];
  const cumS = [0];
  for (let k = 1; k <= dense; k++) {
    const d3 = sub3(samples3[k], samples3[k - 1]);
    const step3 = Math.hypot(d3[0], d3[1], d3[2]);
    let du = dot3(d3, eU), dv = dot3(d3, eV);
    const step2 = Math.hypot(du, dv);
    if (step2 > 1e-12) {
      const s = step3 / step2;
      du *= s;
      dv *= s;
    } else {
      du = step3;
      dv = 0;
    }
    const prev = unrolled[k - 1];
    unrolled.push([prev[0] + du, prev[1] + dv]);
    cumS.push(cumS[k - 1] + step3);
  }
  const midUv = unrolled[dense / 2];
  for (let k = 0; k <= dense; k++) {
    unrolled[k] = [unrolled[k][0] - midUv[0], unrolled[k][1] - midUv[1]];
  }
  const arcTotal = cumS[dense] || spanFrac * line.length;
  const targetArc = line.length * spanFrac;
  const lenScale = arcTotal > 1e-6 && !line.linePoints ? targetArc / arcTotal : 1;
  if (lenScale !== 1) {
    for (let k = 0; k <= dense; k++) {
      unrolled[k] = [unrolled[k][0] * lenScale, unrolled[k][1] * lenScale];
      cumS[k] *= lenScale;
    }
  }
  const totalS = cumS[dense] || 1;
  const pointAtFrac = (u: number): [number, number] => {
    const target = Math.max(0, Math.min(1, u)) * totalS;
    let i = 1;
    while (i < dense && cumS[i] < target) i++;
    const sA = cumS[i - 1], sB = cumS[i], w = sB > sA ? (target - sA) / (sB - sA) : 0;
    return [
      unrolled[i - 1][0] + (unrolled[i][0] - unrolled[i - 1][0]) * w,
      unrolled[i - 1][1] + (unrolled[i][1] - unrolled[i - 1][1]) * w,
    ];
  };

  const nIn = BRIM_DEFAULTS.innerSegs;
  const inner: [number, number][] = [];
  for (let k = 0; k <= nIn; k++) {
    const p = pointAtFrac(k / nIn);
    inner.push(pt(p[0], p[1]));
  }

  const outer: [number, number][] = [];
  if (peaked) {
    const nOut = BRIM_DEFAULTS.outerSegs;
    for (let k = nOut - 1; k >= 1; k--) {
      const f = -1 + (2 * k) / nOut;
      const p = pointAtFrac((f + 1) / 2);
      outer.push(pt(p[0], p[1] + depth * Math.sqrt(Math.max(0, 1 - f ** 4))));
    }
  } else {
    for (let k = nIn; k >= 0; k--) {
      const prev = inner[Math.max(0, k - 1)], next = inner[Math.min(nIn, k + 1)];
      const dx = next[0] - prev[0], dy = next[1] - prev[1], l = Math.hypot(dx, dy) || 1;
      outer.push(pt(inner[k][0] - (dy / l) * depth, inner[k][1] + (dx / l) * depth));
    }
  }

  return [{
    name,
    along: line.along,
    ...(o.span ? { span: o.span } : {}),
    sewn: [0, nIn],
    outline: [...inner, ...outer],
    ...commonProps,
  }];
}

export interface RuffleShape {
  name?: string;
  /** Gathered top-edge ratio over the host line's span length (default 1.6). */
  ratio?: number;
  /** Drop length of the ruffle tier, metres (default 0.18). */
  length?: number;
  /** Bottom-edge flare ratio over the sewn top edge (default 1.25). */
  flare?: number;
  span?: [number, number];
  material?: FabricName;
  rgba?: number[];
}

export const RUFFLE_DEFAULTS = { ratio: 1.6, length: 0.18, flare: 1.25 };

/** A gathered, flared ruffle / flounce tier sewn along `line`. */
export function ruffleShape(line: SewOnLine, o: RuffleShape = {}): GarmentAttachment[] {
  const spanFrac = o.span
    ? (line.closed && o.span[1] < o.span[0] ? 1 - o.span[0] + o.span[1] : Math.max(0.01, Math.abs(o.span[1] - o.span[0])))
    : 1;
  const topW = Math.max(0.02, line.length * spanFrac * (o.ratio ?? RUFFLE_DEFAULTS.ratio));
  const drop = Math.max(0.02, o.length ?? RUFFLE_DEFAULTS.length);
  const flare = Math.max(0.2, o.flare ?? RUFFLE_DEFAULTS.flare);
  const ext = (topW * (flare - 1)) / 2;
  return [{
    name: o.name ?? 'ruffle',
    along: line.along,
    ...(o.span ? { span: o.span } : {}),
    sewn: [0, 1],
    outline: [pt(0, 0), pt(topW, 0), pt(topW + ext, -drop), pt(-ext, -drop)],
    ...(o.material ? { material: o.material } : {}),
    ...(o.rgba ? { rgba: o.rgba } : {}),
  }];
}

export interface PocketShape {
  name?: string;
  /** Width across the patch pocket, metres (default 0.11). */
  width?: number;
  /** Height of the patch pocket, metres (default 0.12). */
  height?: number;
  /** Miter bevel fraction of `min(width, height)` on the bottom corners (default 0.18; 0 for square corners). */
  miter?: number;
  /** Optional fraction `0..1` along `line` where the pocket is centred. */
  at?: number;
  span?: [number, number];
  material?: FabricName;
  rgba?: number[];
}

export const POCKET_DEFAULTS = { width: 0.11, height: 0.12, miter: 0.18 };

/** A mitered-bottom (or rectangular) patch pocket sewn along `line`. */
export function pocketShape(line: SewOnLine, o: PocketShape = {}): GarmentAttachment[] {
  const w = Math.max(0.03, o.width ?? POCKET_DEFAULTS.width);
  const h = Math.max(0.03, o.height ?? POCKET_DEFAULTS.height);
  const m = Math.max(0, Math.min(0.45, o.miter ?? POCKET_DEFAULTS.miter)) * Math.min(w, h);
  const outline: [number, number][] = m > 1e-4
    ? [pt(0, 0), pt(w, 0), pt(w, -(h - m)), pt(w - m, -h), pt(m, -h), pt(0, -(h - m))]
    : [pt(0, 0), pt(w, 0), pt(w, -h), pt(0, -h)];
  let span = o.span;
  if (!span && o.at !== undefined) {
    const half = Math.min(0.48, w / Math.max(w * 1.05, line.length) / 2);
    span = line.closed
      ? [r4((((o.at - half) % 1) + 1) % 1), r4((((o.at + half) % 1) + 1) % 1)]
      : [r4(Math.max(0, o.at - half)), r4(Math.min(1, o.at + half))];
  }
  return [{
    name: o.name ?? 'pocket',
    along: line.along,
    ...(span ? { span } : {}),
    sewn: [0, 1],
    tacked: [[1, 0]],
    outline,
    lies: true,
    ...(o.material ? { material: o.material } : {}),
    ...(o.rgba ? { rgba: o.rgba } : {}),
  }];
}

export interface BowShape {
  name?: string;
  /** Total span across both bow loops, metres (default 0.16). */
  width?: number;
  /** Loop ribbon height, metres (default 0.055). */
  height?: number;
  /** Hanging tail drop length, metres (default 0.16; alias `length`). */
  tail?: number;
  length?: number;
  /** Fraction `0..1` along `line` where the knot is centred (default: 0 on closed lines, 0.5 on open lines). */
  at?: number;
  span?: [number, number];
  material?: FabricName;
  rgba?: number[];
}

export const BOW_DEFAULTS = { width: 0.16, height: 0.055, tail: 0.16 };

/**
 * Structured ribbon bow attachment: splayed swallowtail hanging tails under
 * crisp butterfly loops, sewn along a short knot span of `line`.
 */
export function bowShape(line: SewOnLine, o: BowShape = {}): GarmentAttachment[] {
  const base = o.name ?? 'bow';
  const W = Math.max(0.05, o.width ?? BOW_DEFAULTS.width), halfW = W / 2;
  const H = Math.max(0.02, o.height ?? BOW_DEFAULTS.height);
  const T = Math.max(0.04, o.tail ?? o.length ?? BOW_DEFAULTS.tail);
  const knotW = Math.max(0.018, Math.min(0.036, W * 0.2)), hk = knotW / 2;
  const at = o.at ?? (line.closed ? 0 : 0.5);
  const halfSpan = Math.min(0.25, Math.max(0.02, knotW / Math.max(knotW * 2, line.length) / 2));
  const span: [number, number] = o.span ?? (line.closed
    ? [r4((((at - halfSpan) % 1) + 1) % 1), r4((((at + halfSpan) % 1) + 1) % 1)]
    : [r4(Math.max(0, at - halfSpan)), r4(Math.min(1, at + halfSpan))]);

  const ribW = Math.max(0.018, H * 0.55);
  const splay = Math.max(ribW * 0.75, halfW * 0.45);
  const tipNotch = Math.min(ribW * 0.3, T * 0.25);
  const crotchV = -Math.min(ribW * 0.75, T * 0.45);
  const tails: GarmentAttachment = {
    name: `${base}Tails`,
    along: line.along,
    span,
    sewn: [0, 1],
    outline: [
      pt(-hk, 0),
      pt(hk, 0),
      pt(splay + ribW * 0.7, -T),
      pt(splay, -T + tipNotch),
      pt(0, crotchV),
      pt(-splay, -T + tipNotch),
      pt(-splay - ribW * 0.7, -T),
    ],
    ...(o.material ? { material: o.material } : {}),
    ...(o.rgba ? { rgba: o.rgba } : {}),
  };

  const knotH = Math.max(0.016, H * 0.5);
  const rise = H * 0.22, drop = H * 0.78;
  const loops: GarmentAttachment = {
    name: base,
    along: line.along,
    span,
    sewn: [0, 1],
    outline: [
      pt(-hk, 0),
      pt(hk, 0),
      pt(halfW * 0.55, rise * 0.85),
      pt(halfW * 0.92, rise),
      pt(halfW, -drop * 0.25),
      pt(halfW * 0.92, -drop * 0.9),
      pt(halfW * 0.55, -drop),
      pt(hk, -knotH),
      pt(-hk, -knotH),
      pt(-halfW * 0.55, -drop),
      pt(-halfW * 0.92, -drop * 0.9),
      pt(-halfW, -drop * 0.25),
      pt(-halfW * 0.92, rise),
      pt(-halfW * 0.55, rise * 0.85),
    ],
    materialOverrides: { thickness: 0.0014, young: 3e7 },
    ...(o.material ? { material: o.material } : {}),
    ...(o.rgba ? { rgba: o.rgba } : {}),
  };

  return [tails, loops];
}

export interface PatchShape {
  name?: string;
  /** Appliqué silhouette shape (default `'patch'`). */
  kind?: MotifKind;
  /** Across the appliqué patch, metres (default 0.08). */
  size?: number;
  /** Fraction `0..1` along `line` where the patch is centred (default: 0 on closed lines, 0.5 on open lines). */
  at?: number;
  span?: [number, number];
  material?: FabricName;
  rgba?: number[];
}

export const PATCH_DEFAULTS: { kind: MotifKind; size: number } = { kind: 'patch', size: 0.08 };

/**
 * An appliqué cloth patch (`patch`, `star`, `heart`, `crest`, `flower`, `badge`,
 * `diamond`, `circle`) generated as an ordinary `GarmentAttachment` fabric piece.
 */
export function patchShape(line: SewOnLine, o: PatchShape = {}): GarmentAttachment[] {
  const kind: MotifKind = o.kind ?? PATCH_DEFAULTS.kind;
  const size = Math.max(0.02, o.size ?? PATCH_DEFAULTS.size);
  const raw = motifOutline(kind, size, 0);
  // Shift polygon so its top edge sits at v = 0 along `line` and its body hangs over the cloth below, tacked all round.
  let maxV = -Infinity, minU = Infinity, maxU = -Infinity;
  for (const [u, v] of raw) {
    if (v > maxV) maxV = v;
    if (u < minU) minU = u;
    if (u > maxU) maxU = u;
  }
  const outline: [number, number][] = raw.map(([u, v]) => pt(u, v - maxV));
  // Pick the topmost segment (highest midpoint v) as `sewn` along `line` and tack the remaining perimeter onto the garment.
  let bestIdx = 0, bestV = -Infinity;
  for (let i = 0; i < outline.length; i++) {
    const j = (i + 1) % outline.length;
    const mv = 0.5 * (outline[i][1] + outline[j][1]);
    if (mv > bestV) { bestV = mv; bestIdx = i; }
  }
  const nextIdx = (bestIdx + 1) % outline.length;
  const at = o.at ?? (line.closed ? 0 : 0.5);
  const wSpan = Math.max(0.015, Math.hypot(outline[nextIdx][0] - outline[bestIdx][0], outline[nextIdx][1] - outline[bestIdx][1]));
  const half = Math.min(0.45, wSpan / Math.max(wSpan * 1.1, line.length) / 2);
  const span: [number, number] = o.span ?? (line.closed
    ? [r4((((at - half) % 1) + 1) % 1), r4((((at + half) % 1) + 1) % 1)]
    : [r4(Math.max(0, at - half)), r4(Math.min(1, at + half))]);
  return [{
    name: o.name ?? kind,
    along: line.along,
    span,
    sewn: [bestIdx, nextIdx],
    tacked: [[nextIdx, bestIdx]],
    outline,
    lies: true,
    ...(o.material ? { material: o.material } : {}),
    ...(o.rgba ? { rgba: o.rgba } : {}),
  }];
}
